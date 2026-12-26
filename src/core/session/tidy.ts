// The nightly tidy: the same comparison and the same write path as a session save, run over the whole memory. It folds
// repeats and nothing else. Lines that disagree, and lines that look like an update nobody recorded, are listed for a
// decision, never guessed. A folded line stays in its file, closed and pointing at the line that was kept.
import { scanPrivacy } from "../privacy.ts";
import { errorCode } from "../tool-kit.ts";
import type { Actor, FileChange, MemoryStore } from "../types.ts";
import { compareStatements } from "./compare.ts";
import { sameSection } from "./lines.ts";
import { closeInto, lineView, sameScope, standsAlone, type LineView } from "./plan.ts";
import { commitChange, fileRecord, newSaveId, SAVE_SCHEMA_ID } from "./record.ts";
import { roughKeys } from "./statement.ts";
import { MemoryView, rank, type StoredLine } from "./view.ts";

export const TIDY_TOOL = "nightly_tidy";
export const TIDY_MAX_EDITS = 20;
export const TIDY_QUIET_MINUTES = 30;
/** Lines a person kept by undoing a tidy; they are not folded again. */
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
export const lineKey = (l: { path: string; id: string }): string => `${l.path}#${l.id}`;

const MONTH = /^(?:jan(?:uary|uari)?|feb(?:ruary|ruari)?|march|april|june?|july?|august|sept(?:ember)?|october|november|december|one|two|three|four|five|six|seven|eight|nine|ten)$/;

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
  const frames = new Map<string, StoredLine[]>();
  const keys = new Map<string, StoredLine[]>();
  const push = (m: Map<string, StoredLine[]>, k: string, l: StoredLine): void => void (m.get(k)?.push(l) ?? m.set(k, [l]));
  for (const l of view.all()) {
    if (!l.open) continue;
    const words = roughKeys(plainValues(l.fact.text)).sort();
    if (words.length < 2) continue;
    push(repeats, words.join(" "), l);
    push(frames, words.filter((w) => !/\d/.test(w) && !MONTH.test(w)).join(" "), l);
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
        const rel = compareStatements(view.statement(old.fact), view.statement(k.fact));
        return rel.kind === "same" && rel.exact && sameMeaningHere(old, k, view);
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
  const list = (kind: TidyDecision["kind"], lines: StoredLine[], why: string, key?: string): void => {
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
    if (others.length > 0) list("same_key", [first, ...others].slice(0, 5), `More than one current line has the key ${key}. Keep the right one with memory_supersede, or change the key of a line that is about something else.`, key);
  }
  for (const [frame, group] of frames) {
    if (group.length < 2 || group.length > MAX_GROUP || frame === "") continue;
    const lines = group.filter((l) => !lost(l)).sort((a, b) => (dateOf(a) < dateOf(b) ? 1 : -1));
    for (let i = 0; i < lines.length; i++) {
      for (let j = i + 1; j < lines.length; j++) {
        const [newer, older] = [lines[i]!, lines[j]!];
        if (newer.fact.key && older.fact.key) continue;
        if (!sameMeaningHere(newer, older, view)) continue;
        const rel = compareStatements(view.statement(newer.fact), view.statement(older.fact));
        if (rel.kind === "update" || (rel.kind === "ask" && rel.score >= 0.5)) {
          list("probable_update", [newer, older], "They say the same thing with different values. If the first replaces the second, record it with memory_supersede; if both are true, leave them.");
        }
      }
    }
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
  const [log, keepFile] = [await store.get(logPath), await store.get(KEEP_PATH)];
  const view = new MemoryView(snap.files, now.toISOString().slice(0, 10));
  const plan = planTidy(view, { ...(opts.maxEdits !== undefined ? { maxEdits: opts.maxEdits } : {}), keep: new Set(parseKeep(keepFile?.content)) });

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
