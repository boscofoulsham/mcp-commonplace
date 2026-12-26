// The record of one automatic change, and the commit that carries it (docs/session-saving.md).
//
// Every save, undo and tidy writes one JSON file, evals/saves/<yyyy-mm>/<save_id>.json, in the same commit as the
// change itself: the exact lines it changed, before and after. So a save_id is all memory_undo needs, from any app and
// on any day; nothing is kept in the Worker. One file per change, not a monthly log, keeps each write small.
import { gitBlobSha } from "../../store/memory.ts";
import { errorCode } from "../tool-kit.ts";
import { checkedChanges } from "../unread.ts";
import { MemoryError, type Actor, type FileChange, type MemoryStore, type Snapshot, type StoredFile } from "../types.ts";
import type { Draft, LineChange } from "./lines.ts";

export const SAVE_SCHEMA_ID = "mcp-commonplace.save/v1";
export const MAX_ATTEMPTS = 4; // as in tools.ts: the first try plus up to 3 retries when something else wrote first

export type SaveKind = "save" | "undo" | "tidy";

export interface FileRecord {
  path: string;
  /** Git blob SHA before and after; null when the file did not exist. */
  before: string | null;
  after: string | null;
  changes: LineChange[];
}

export interface SaveRecord {
  schema: typeof SAVE_SCHEMA_ID;
  id: string;
  kind: SaveKind;
  ts: string;
  client: string;
  user: string;
  summary: string;
  /** For an undo: the change it reversed. */
  undoes?: string;
  /** Set on a change that was undone, to the undo's id. */
  undone_by?: string;
  results: Array<{ action: string; path: string | null; id: string | null }>;
  files: FileRecord[];
}

const SAVE_ID = /^sv_(\d{4}-(?:0[1-9]|1[0-2]))-(?:0[1-9]|[12]\d|3[01])_[0-9a-f]{8}$/;

export function newSaveId(now: Date): string {
  const hex = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `sv_${now.toISOString().slice(0, 10)}_${hex}`;
}

/** Where a save's record is, from its id alone. */
export function recordPath(saveId: string): string {
  const m = SAVE_ID.exec(saveId.trim());
  if (!m) {
    throw new MemoryError("INVALID_FORMAT", "That is not a save id.", {
      hint: 'A save id looks like "sv_2026-12-09_1a2b3c4d". It is in the result of memory_save_session, and in the names of the files under evals/saves/ in the memory repository.',
    });
  }
  return `evals/saves/${m[1]}/${saveId.trim()}.json`;
}

export function parseRecord(text: string): SaveRecord | null {
  try {
    const r = JSON.parse(text) as SaveRecord;
    return r && r.schema === SAVE_SCHEMA_ID && Array.isArray(r.files) ? r : null;
  } catch {
    return null;
  }
}

export async function fileRecord(d: Draft, deleted = false): Promise<FileRecord> {
  return {
    path: d.path,
    before: d.before === null ? null : await gitBlobSha(d.before),
    after: deleted ? null : await gitBlobSha(d.content),
    changes: deleted ? (d.before ?? "").split("\n").map((old, i) => ({ line: i + 1, old, new: null })) : d.changes(),
  };
}

export interface Change {
  record: SaveRecord;
  /** Memory files to write or, with null, delete. */
  files: FileChange[];
  /** Other files of the same commit: a tidy log, the record of an undone save. */
  logs?: FileChange[];
  /** Added to the commit's subject line. */
  note?: string;
}

export interface Committed {
  commit: string | null;
  saved: StoredFile[];
}

/** One commit with the change, its record and its logs, only if nothing has been written since `snap`. */
export async function commitChange(store: MemoryStore, snap: Snapshot, change: Change, tool: string, actor: Actor): Promise<Committed> {
  if (!store.commitMany) {
    throw new MemoryError("NOT_CONFIGURED", "This memory store cannot write several files in one commit, which session saving needs.", {
      hint: "Use memory_append and memory_supersede instead.",
    });
  }
  if (!snap.head) {
    throw new MemoryError("NOT_FOUND", "The memory repository is empty, so there is no branch to commit to yet.", {
      hint: "Write the first fact with memory_append, then save the session.",
    });
  }
  const { record } = change;
  const n = record.results.filter((r) => ["added", "merged", "superseded", "folded"].includes(r.action)).length;
  const subject = record.kind === "undo" ? `${record.id} (undoes ${record.undoes})` : `${record.id} (${n} ${n === 1 ? "fact" : "facts"})${change.note ?? ""}`;
  const all = [...(await checkedChanges(snap, [...change.files, ...(change.logs ?? [])])), { path: recordPath(record.id), content: `${JSON.stringify(record, null, 1)}\n` }];
  const out = await store.commitMany(all, snap.head, { tool, actor }, subject);
  return { commit: out.commit ?? null, saved: out.filter((f) => change.files.some((c) => c.path === f.path)) };
}

/**
 * After a failed commit: whether its record is there, because the commit was made and only the answer was lost. When that
 * cannot be told, the error names the save_id, so that the change can still be undone if it turns out to be there.
 */
export async function landed(store: MemoryStore, saveId: string, err: unknown): Promise<boolean> {
  const code = errorCode(err);
  if (code !== "UPSTREAM_ERROR" && code !== "VERSION_CONFLICT") return false;
  try {
    if (await store.get(recordPath(saveId))) return true;
  } catch {
    // Still unknown.
  }
  const e = err as MemoryError;
  if (!e.details?.maybe_written) return false;
  throw new MemoryError(e.code, e.message, {
    hint: `${e.hint ? `${e.hint} ` : ""}The change may have been written although no answer came. Its save_id would be "${saveId}": memory_undo with it reverses the change, or says NOT_FOUND if there is none.`,
    details: { ...e.details, save_id: saveId },
  });
}

/**
 * Plans and commits, planning again from a fresh read when something else wrote in between, so another agent's edit is
 * never overwritten. `plan` returns no change when there is nothing to store, and `logs` when there is only something to note.
 */
export async function withRetry<T>(
  store: MemoryStore,
  saveId: string,
  plan: (snap: Snapshot) => Promise<{ change: Change | null; result: T; logs?: FileChange[] }>,
  meta: { tool: string; actor: Actor },
): Promise<{ result: T; committed: Committed | null }> {
  let last: T | undefined;
  for (let attempt = 1; ; attempt++) {
    // Fresh, also the first time: a plan can end without a commit, and then nothing else would notice an old snapshot.
    const snap = await store.snapshot({ fresh: true });
    const { change, result, logs } = await plan(snap);
    // The commit can have landed although the answer was lost (GitHub said 5xx). Then a second plan finds all of it stored.
    if (attempt > 1 && last !== undefined && (await store.get(recordPath(saveId)))) return { result: last, committed: { commit: null, saved: [] } };
    if (!change && !logs?.length) return { result, committed: null };
    try {
      if (!change) {
        // Only a note for the tidy: there is no line to undo, so no record.
        const out = store.commitMany && snap.head ? await store.commitMany(logs!, snap.head, meta, "two lines are both true") : null;
        return { result, committed: out && { commit: out.commit ?? null, saved: [] } };
      }
      return { result, committed: await commitChange(store, snap, change, meta.tool, meta.actor) };
    } catch (err) {
      if (errorCode(err) !== "VERSION_CONFLICT" || attempt >= MAX_ATTEMPTS) {
        if (change && (await landed(store, saveId, err))) return { result, committed: { commit: null, saved: [] } };
        throw err;
      }
      last = result;
    }
  }
}
