// The nightly tidy: the same comparison and the same write path as a session save, run over the whole memory. It folds
// identical lines and nothing else. Lines that disagree or look alike are listed for a decision, never guessed. A folded line stays in its file, closed and pointing at the line that was kept.
import { scanPrivacy } from "../privacy.ts";
import { errorCode } from "../tool-kit.ts";
import type { Actor, FileChange, MemoryStore } from "../types.ts";
import { compareStatements } from "./compare.ts";
import { sameSection } from "./lines.ts";
import { closeInto, lineKey, lineView, pairKey, sameScope, standsAlone, worthListing, type LineView } from "./plan.ts";
import { commitChange, fileRecord, newSaveId, SAVE_SCHEMA_ID } from "./record.ts";
import { roughKeys } from "./statement.ts";
import { MemoryView, rank, type StoredLine } from "./view.ts";

export const TIDY_TOOL = "nightly_tidy";
export const TIDY_MAX_EDITS = 20;
export const TIDY_QUIET_MINUTES = 30;
/**
 * What was settled, so that it does not come up again: a line brought back by undoing a tidy ("path#id"), and two lines
 * that are both true ("path#id | path#id"), because an agent answered "none".
 */
export const KEEP_PATH = "evals/tidy/keep.json";
const MAX_DECISIONS = 20;
/** Lines compared with each other within one group; more alike lines than this are a list, not a mistake. */
const MAX_GROUP = 12;
const MORE = ", more to do";

export interface TidyDecision {
  kind: "same_key" | "probable_update";
  key?: string;
  lines: LineView[];
  why: string;
}

export interface TidyPlan {
  folded: Array<{ path: string; id: string; into: { path: string; id: string } }>;
  decisions: TidyDecision[];
  /** The edit limit was reached with more to fold. */
  more: boolean;
}

export interface TidyLogEntry {
  ts: string;
  save_id: string | null;
  folded: TidyPlan["folded"];
  decisions: TidyDecision[];
  more: boolean;
}

export const tidyLogPath = (now: Date): string => `evals/tidy/${now.toISOString().slice(0, 7)}.jsonl`;

const MONTH = /^(?:jan(?:uary|uari)?|feb(?:ruary|ruari)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|one|two|three|four|five|six|seven|eight|nine|ten)$/;

/** The common other ways to write a value, so that "£4 per month" and "4 pounds a month" are looked at together. */
function plainValues(text: string): string {
  return /[£$€%]|\d(?:st|nd|rd|th)\b|\d,\d/.test(text)
    ? text
        .replace(/(\d),(?=\d{3})/g, "$1")
        .replace(/([£$€])\s?(\d[\d.]*)/g, (_, c: string, n: string) => `${n} ${c === "£" ? "pounds" : c === "$" ? "dollars" : "euros"}`)
        .replace(/%/g, " percent")
        .replace(/(\d)(?:st|nd|rd|th)\b/g, "$1")
    : text;
}

/** Comparing a pair costs far more than finding it, so a night has a limit on pairs. */
const MAX_PAIRS = 1500;

/**
 * Finds the pairs of lines worth comparing in full, without comparing every line with every other. Two lines meet when
 * their words are the same, numbers and months aside, after leaving out up to two neighbouring words of either ("uses
 * Stripe for", "uses Paddle for"; "supports", "no longer supports"), or when they name the same attribute ("Snoozly's
 * CEO is ..."). Word sets are sums of one random-looking number per word, which is much cheaper than joining text.
 */
class AlikeLines {
  private readonly lines: StoredLine[] = [];
  /** By how much the lines of a group have in common: all words, or the attribute; one word left out; two. */
  private readonly groups = [new Map<number, number[]>(), new Map<number, number[]>(), new Map<number, number[]>()] as const;
  private readonly numbers = new Map<string, number>();

  private numberOf(word: string): number {
    let n = this.numbers.get(word);
    if (n === undefined) {
      n = 2166136261;
      for (let i = 0; i < word.length; i++) n = Math.imul(n ^ word.charCodeAt(i), 16777619);
      // Two mixes side by side: 45 bits, so that a sum over any line stays exact and rarely meets another by accident.
      n = (Math.imul(n ^ (n >>> 15), 2246822519) >>> 0) * 8192 + ((Math.imul(n ^ (n >>> 13), 3266489917) >>> 0) & 8191);
      this.numbers.set(word, n);
    }
    return n;
  }

  add(l: StoredLine): void {
    const text = plainValues(l.fact.text);
    const all = roughKeys(text);
    if (all.length < 2) return;
    const words = all.filter((w) => !/\d/.test(w) && !MONTH.test(w)).map((w) => this.numberOf(w));
    if (words.length === 0) return;
    const at = this.lines.push(l) - 1;
    const put = (level: 0 | 1 | 2, key: number): void => {
      const g = this.groups[level].get(key);
      if (!g) this.groups[level].set(key, [at]);
      else if (g[g.length - 1] !== at) g.push(at);
    };
    const sum = words.reduce((a, b) => a + b, 0);
    // A line that is another with one or two words left out has to meet it too, so whole lines are in every level.
    for (const level of [0, 1, 2] as const) put(level, sum);
    for (let i = 0; i < words.length && words.length > 2; i++) {
      put(1, sum - words[i]!);
      put(2, sum - words[i]!);
      if (words.length > 3 && i + 1 < words.length) put(2, sum - words[i]! - words[i + 1]!);
    }
    const verb = /\s(?:is|are|was|were)\s/i.exec(text);
    const subject = verb ? roughKeys(text.slice(0, verb.index)) : [];
    if (subject.length > 1) put(0, -subject.reduce((a, w) => a + this.numberOf(w), 0));
  }

  /** Pairs that share the most first, each once. */
  *pairs(): Iterable<[StoredLine, StoredLine]> {
    const seen = new Set<number>();
    for (const groups of this.groups) {
      for (const g of groups.values()) {
        if (g.length < 2 || g.length > MAX_GROUP) continue;
        for (let i = 0; i < g.length; i++) {
          for (let j = i + 1; j < g.length; j++) {
            const id = g[i]! * this.lines.length + g[j]!;
            if (seen.has(id)) continue;
            if (seen.size >= MAX_PAIRS) return;
            seen.add(id);
            yield [this.lines[g[i]!]!, this.lines[g[j]!]!];
          }
        }
      }
    }
  }
}

const BOTH_TRUE = 'If both are true, send one of them to memory_save_session with replaces "none", and this is not listed again.';

const lineKeyed = (l: StoredLine): { path: string; id: string } => ({ path: l.path, id: l.fact.id });

/** The lines that still have another line among them they were not said to be separate from. */
export function unsettled<T extends { path: string; id: string }>(lines: T[], keep: ReadonlySet<string>): T[] {
  return lines.filter((a) => lines.some((b) => b !== a && !keep.has(pairKey(a, b))));
}

export const keepFile = (keep: Iterable<string>): { path: string; content: string } => ({ path: KEEP_PATH, content: `${JSON.stringify([...new Set(keep)].sort(), null, 1)}\n` });

function dateOf(l: StoredLine): string {
  return l.fact.from ?? l.fact.at ?? "";
}

/** The line to keep of two that say the same: the stronger tag, then one with a key, then the newer, then the first. */
function prefer(a: StoredLine, b: StoredLine): number {
  return (
    rank(b.fact.tag) - rank(a.fact.tag) ||
    Number(Boolean(b.fact.key)) - Number(Boolean(a.fact.key)) ||
    (dateOf(a) > dateOf(b) ? -1 : dateOf(a) < dateOf(b) ? 1 : 0) ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : a.fact.line - b.fact.line)
  );
}

/** One fact in two places means the same only if the line names its subject, or both sit under the same heading of one file. */
function sameMeaningHere(a: StoredLine, b: StoredLine, view: MemoryView): boolean {
  const [x, y] = [view.statement(a.fact), view.statement(b.fact)];
  if (a.path !== b.path) return sameScope(x, a.path, y, b.path);
  return sameSection(a.fact, b.fact) || (standsAlone(x) && standsAlone(y));
}

/** Plans the tidy on the view's drafts. */
export function planTidy(view: MemoryView, opts: { maxEdits?: number; keep?: ReadonlySet<string> } = {}): TidyPlan {
  const maxEdits = opts.maxEdits ?? TIDY_MAX_EDITS;
  const plan: TidyPlan = { folded: [], decisions: [], more: false };
  const repeats = new Map<string, StoredLine[]>();
  const alike = new AlikeLines();
  const keys = new Map<string, StoredLine[]>();
  const push = (m: Map<string, StoredLine[]>, k: string, l: StoredLine): void => void (m.get(k)?.push(l) ?? m.set(k, [l]));
  for (const l of view.all()) {
    if (!l.open) continue;
    push(repeats, view.plainOf(l.fact), l);
    alike.add(l);
    if (l.fact.key) push(keys, l.fact.key, l);
  }

  const gone = new Set<StoredLine>();
  const lost = (l: StoredLine): boolean => [...gone].some((g) => g.path === l.path && g.fact.id === l.fact.id);
  for (const group of [...repeats.values()].filter((g) => g.length > 1)) {
    const lines = group.sort(prefer);
    for (let i = 1; i < lines.length; i++) {
      const old = lines[i]!;
      if (!old.fact.tag || opts.keep?.has(lineKey({ path: old.path, id: old.fact.id }))) continue;
      const keep = lines.slice(0, i).find((k) => {
        if (gone.has(k) || !k.fact.tag || rank(k.fact.tag) < rank(old.fact.tag)) return false;
        if (old.fact.key && old.fact.key !== k.fact.key) return false;
        if (opts.keep?.has(pairKey(lineKeyed(old), lineKeyed(k)))) return false;
        return sameMeaningHere(old, k, view);
      });
      if (!keep || [old, keep].some((l) => scanPrivacy(l.fact.text, { path: l.path }).length > 0)) continue;
      if (plan.folded.length >= maxEdits) {
        plan.more = true;
        continue;
      }
      if (!closeInto(old, keep, view)) continue;
      gone.add(old);
      plan.folded.push({ path: old.path, id: old.fact.id, into: { path: keep.path, id: keep.fact.id } });
    }
  }

  const listed = new Set<string>();
  const list = (kind: TidyDecision["kind"], found: StoredLine[], why: string, key?: string): void => {
    const lines = unsettled(found.map((l) => ({ ...lineKeyed(l), line: l })), opts.keep ?? new Set()).map((x) => x.line);
    if (lines.length < 2) return;
    const id = lines.map((l) => lineKey({ path: l.path, id: l.fact.id })).sort().join(" ");
    if (listed.has(id) || plan.decisions.length >= MAX_DECISIONS) return;
    listed.add(id);
    plan.decisions.push({ kind, ...(key ? { key } : {}), lines: lines.map((l) => ({ ...lineView(l), text: l.fact.text.slice(0, 300) })), why });
  };
  for (const [key, group] of keys) {
    const lines = group.filter((l) => !lost(l)).sort(prefer);
    const first = lines[0];
    if (!first) continue;
    const others = lines.filter((l) => l !== first && sameScope(view.statement(l.fact), l.path, view.statement(first.fact), first.path));
    if (others.length > 0) list("same_key", [first, ...others].slice(0, 5), `More than one current line has the key ${key}. Keep the right one with memory_supersede, or change the key of a line that is about something else. ${BOTH_TRUE}`, key);
  }
  const found: Array<{ lines: [StoredLine, StoredLine]; score: number }> = [];
  for (const pair of alike.pairs()) {
    if (lost(pair[0]) || lost(pair[1])) continue;
    const [newer, older] = dateOf(pair[0]) < dateOf(pair[1]) ? [pair[1], pair[0]] : pair;
    if (newer.fact.key && older.fact.key) continue;
    if (opts.keep?.has(pairKey(lineKeyed(newer), lineKeyed(older)))) continue;
    if (!sameMeaningHere(newer, older, view)) continue;
    // The same text twice is here only because someone undid folding it.
    if (view.plainOf(newer.fact) === view.plainOf(older.fact) && [newer, older].some((l) => opts.keep?.has(lineKey(lineKeyed(l))))) continue;
    const rel = compareStatements(view.statement(newer.fact), view.statement(older.fact));
    if (worthListing(rel)) found.push({ lines: [newer, older], score: rel.kind === "ask" ? rel.score : 1 });
  }
  // The likeliest first, because the list has a limit; what is settled makes room for the rest.
  for (const { lines } of found.sort((a, b) => b.score - a.score)) {
    list("probable_update", lines, `They may be two answers to the same thing, or say it twice. If one is out of date or a repeat, close it with memory_supersede. ${BOTH_TRUE}`);
  }
  return plan;
}

export interface TidyOptions {
  store: MemoryStore;
  now: Date;
  maxEdits?: number;
  quietMinutes?: number;
}

export type TidyOutcome = { status: "skipped"; why: string } | { status: "done"; save_id: string | null; commit: string | null; plan: TidyPlan };

const ACTOR: Actor = { client: "nightly-tidy", user: "scheduled" };

export async function runTidy(opts: TidyOptions): Promise<TidyOutcome> {
  const { store, now } = opts;
  const quiet = opts.quietMinutes ?? TIDY_QUIET_MINUTES;
  const last = (await store.lastCommit?.()) ?? null;
  if (last) {
    const age = now.getTime() - Date.parse(last.at);
    if (age < quiet * 60_000) return { status: "skipped", why: `something was written in the last ${quiet} minutes` };
    if (last.subject.startsWith(`memory: ${TIDY_TOOL}`) && !last.subject.endsWith(MORE)) return { status: "skipped", why: "nothing has changed since the last tidy" };
  }
  const snap = await store.snapshot();
  const logPath = tidyLogPath(now);
  const [log, settled] = [await store.get(logPath), await store.get(KEEP_PATH)];
  const view = new MemoryView(snap.files, now.toISOString().slice(0, 10));
  const plan = planTidy(view, { ...(opts.maxEdits !== undefined ? { maxEdits: opts.maxEdits } : {}), keep: new Set(parseKeep(settled?.content)) });

  const previous = lastEntry(log?.content);
  const news = plan.decisions.length > 0 && JSON.stringify(plan.decisions) !== JSON.stringify(previous?.decisions);
  if (plan.folded.length === 0 && !news) return { status: "skipped", why: "nothing to tidy" };

  const saveId = plan.folded.length > 0 ? newSaveId(now) : null;
  const entry: TidyLogEntry = { ts: now.toISOString(), save_id: saveId, folded: plan.folded, decisions: plan.decisions, more: plan.more };
  const line = JSON.stringify(entry).replace(/[\u0085\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const logs: FileChange[] = [{ path: logPath, content: `${log?.content ?? ""}${line}\n` }];

  // Someone may have started writing while this was planning. Anything after the snapshot fails the commit itself.
  const latest = (await store.lastCommit?.()) ?? null;
  if (latest?.head !== last?.head) return { status: "skipped", why: "something was written while the tidy was planning" };
  try {
    if (!saveId) {
      if (!store.commitMany || !snap.head) return { status: "skipped", why: "nothing to tidy" };
      const out = await store.commitMany(logs, snap.head, { tool: TIDY_TOOL, actor: ACTOR }, "decisions listed, no edits");
      return { status: "done", save_id: null, commit: out.commit ?? null, plan };
    }
    const { commit } = await commitChange(
      store,
      snap,
      {
        record: {
          schema: SAVE_SCHEMA_ID,
          id: saveId,
          kind: "tidy",
          ts: now.toISOString(),
          client: ACTOR.client,
          user: ACTOR.user,
          summary: `Folded ${plan.folded.length} repeated ${plan.folded.length === 1 ? "line" : "lines"}`,
          results: plan.folded.map((f) => ({ action: "folded", path: f.path, id: f.id })),
          files: await Promise.all(view.recorded().map((d) => fileRecord(d))),
        },
        files: view.changed().map((d) => ({ path: d.path, content: d.content })),
        logs,
        ...(plan.more ? { note: MORE } : {}),
      },
      TIDY_TOOL,
      ACTOR,
    );
    return { status: "done", save_id: saveId, commit, plan };
  } catch (err) {
    if (errorCode(err) === "VERSION_CONFLICT") return { status: "skipped", why: "something was written while the tidy was planning" };
    throw err;
  }
}

export function parseKeep(text: string | undefined): string[] {
  try {
    const v = JSON.parse(text ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The lines of a tidy log that can be read, oldest first. */
export function logEntries(log: string | undefined): TidyLogEntry[] {
  return (log ?? "").split("\n").flatMap((line) => {
    const e = lastEntry(line);
    return e && Array.isArray(e.folded) ? [e] : [];
  });
}

/** The newest line of a tidy log, or null. */
export function lastEntry(log: string | undefined): TidyLogEntry | null {
  const line = log?.trimEnd().split("\n").pop();
  try {
    const v = line ? (JSON.parse(line) as TidyLogEntry) : null;
    return v && Array.isArray(v.decisions) ? v : null;
  } catch {
    return null;
  }
}
