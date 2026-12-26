// The nightly tidy: the same write path as a session save, run over the whole memory. It folds identical lines and
// nothing else. The most similar lines are listed as candidates for an agent to look at; the tidy does not know whether
// they disagree. A folded line stays in its file, closed and pointing at the line that was kept.
import { scanPrivacy } from "../privacy.ts";
import { isDotted } from "../retrieval/updates.ts";
import { errorCode } from "../tool-kit.ts";
import { MemoryError, type Actor, type FileChange, type MemoryStore } from "../types.ts";
import { closeInto, lineKey, lineView, otherProject, pairKey, type LineView } from "./plan.ts";
import { commitChange, fileRecord, landed, newSaveId, SAVE_SCHEMA_ID } from "./record.ts";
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
/** A line is in at most this many listed pairs, so that one list of look-alikes does not fill the log. */
const MAX_PER_LINE = 3;
/** Pairs less alike than this are not listed; 1 means the same words. Chosen on invented pairs, see docs/session-saving.md. */
const ALIKE = 0.45;
const MORE = ", more to do";

export interface TidyDecision {
  kind: "same_key" | "similar";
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

const BOTH_TRUE = 'If both are true, send one of them to memory_save_session with its path, stored_line_id set to its id and replaces "none", and this is not listed again.';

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

/** Lines with one key for one attribute: a plain key means that only within a file, as in MemoryView.withKey. */
const keyGroup = (l: StoredLine): string => (isDotted(l.fact.key!) ? l.fact.key! : `${l.path}#${l.fact.key!}`);

/** Plans the tidy on the view's drafts. */
export function planTidy(view: MemoryView, opts: { maxEdits?: number; keep?: ReadonlySet<string> } = {}): TidyPlan {
  const maxEdits = opts.maxEdits ?? TIDY_MAX_EDITS;
  const plan: TidyPlan = { folded: [], decisions: [], more: false };
  const repeats = new Map<string, StoredLine[]>();
  const keys = new Map<string, StoredLine[]>();
  const push = (m: Map<string, StoredLine[]>, k: string, l: StoredLine): void => void (m.get(k)?.push(l) ?? m.set(k, [l]));
  for (const l of view.all()) {
    if (!l.open) continue;
    // The parser reads a bullet's first line. With more text below it, two bullets that start alike may say different things.
    if (!l.more) push(repeats, view.plainOf(l), l);
    if (l.fact.key) push(keys, keyGroup(l), l);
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
        // The same words under another heading or in another file can be about somebody or something else.
        return old.path === k.path && view.placeOf(old).id === view.placeOf(k).id;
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
    plan.decisions.push({ kind, ...(key ? { key } : {}), lines: lines.map(lineView), why });
  };
  for (const group of keys.values()) {
    const lines = group.filter((l) => !lost(l)).sort(prefer);
    const first = lines[0];
    if (!first) continue;
    const key = first.fact.key!;
    const others = lines.filter((l) => l !== first && !otherProject(l.path, first.path));
    if (others.length > 0) list("same_key", [first, ...others].slice(0, 5), `More than one current line has the key ${key}. Keep the right one with memory_supersede, or change the key of a line that is about something else. ${BOTH_TRUE}`, key);
  }
  // The most alike first, because the list has a limit; what is settled makes room for the rest.
  const times = new Map<StoredLine, number>();
  for (const { a, b } of view.similar().pairs(ALIKE)) {
    if (plan.decisions.length >= MAX_DECISIONS) break;
    const [newer, older] = dateOf(a) < dateOf(b) ? [b, a] : [a, b];
    // Two different keys are two attributes, and one key is listed above, unless it is a plain one in two files.
    if (newer.fact.key && older.fact.key && (newer.fact.key !== older.fact.key || keyGroup(newer) === keyGroup(older))) continue;
    if (otherProject(newer.path, older.path) || opts.keep?.has(pairKey(lineKeyed(newer), lineKeyed(older)))) continue;
    // The same text twice may be here because someone undid folding it.
    if (view.plainOf(newer) === view.plainOf(older) && [newer, older].some((l) => opts.keep?.has(lineKey(lineKeyed(l))))) continue;
    if ([newer, older].some((l) => (times.get(l) ?? 0) >= MAX_PER_LINE)) continue;
    for (const l of [newer, older]) times.set(l, (times.get(l) ?? 0) + 1);
    list("similar", [newer, older], `These lines are similar. They are only candidates: the tidy cannot tell whether one is out of date, a repeat, or both are true. If one should go, close it with memory_supersede. ${BOTH_TRUE}`);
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
  const snap = await store.snapshot({ fresh: true });
  const logPath = tidyLogPath(now);
  const [log, settled] = [await store.get(logPath), await store.get(KEEP_PATH)];
  // A file that could not be read is left out: lines are only folded into another line of their own file.
  const view = new MemoryView(snap.files, now.toISOString().slice(0, 10), snap.unread);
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
    if (saveId && (await landed(store, saveId, err))) return { status: "done", save_id: saveId, commit: null, plan };
    if (errorCode(err) === "VERSION_CONFLICT") return { status: "skipped", why: "something was written while the tidy was planning" };
    throw err;
  }
}

/** Throws for a list that is there but broken: read as empty, it would be written over and everything settled would come up again. */
export function parseKeep(text: string | undefined): string[] {
  try {
    const v = JSON.parse(text ?? "[]") as unknown;
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  } catch {
    // Reported below.
  }
  throw new MemoryError("INVALID_FORMAT", `${KEEP_PATH} is not a JSON list.`, {
    hint: "Nothing was changed. Someone edited that file by hand. The owner can restore it from its history in the memory repository, or delete it.",
  });
}

/** The lines of a tidy log that can be read, oldest first. */
export function logEntries(log: string | undefined): TidyLogEntry[] {
  return (log ?? "").split("\n").flatMap((line) => {
    const e = lastEntry(line);
    return e && Array.isArray(e.folded) ? [e] : [];
  });
}

/** The newest entry of this month's log, or of last month's while this month has none, so that a new month does not hide what is open. */
export async function lastTidy(store: MemoryStore, now: Date): Promise<TidyLogEntry | null> {
  const before = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return lastEntry((await store.get(tidyLogPath(now)))?.content) ?? lastEntry((await store.get(tidyLogPath(before)))?.content);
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
