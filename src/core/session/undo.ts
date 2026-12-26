// Reverses one automatic change with a new commit. If the files are as the change left them, they come back byte for
// byte. If they have been edited since, only this change's own lines are put back, and if any of those lines was
// edited the undo is refused and says which.
import { gitBlobSha } from "../../store/memory.ts";
import { parseFactLine } from "../format.ts";
import { MemoryError, type Snapshot } from "../types.ts";
import { assertRead } from "../unread.ts";
import { Draft } from "./lines.ts";
import { fileRecord, type Change, type FileRecord, type SaveRecord, SAVE_SCHEMA_ID } from "./record.ts";
import { logEntries, tidyLogPath } from "./tidy.ts";
import { MemoryView, type StoredLine } from "./view.ts";

export interface TouchedLine {
  path: string;
  line: number | null;
  id: string | null;
  text: string;
  why: string;
}

const describe = (path: string, raw: string, line: number | null, why: string): TouchedLine => {
  const f = parseFactLine(raw, 1);
  return { path, line, id: f?.id ?? null, text: f?.text ?? raw, why };
};

const listed = (touched: TouchedLine[]): string => touched.slice(0, 5).map((t) => `${t.path}${t.id ? ` ${t.id}` : ""}: ${t.why}`).join("; ");

function refuse(saveId: string, touched: TouchedLine[]): never {
  throw new MemoryError("VERSION_CONFLICT", `${saveId} was not undone, because later edits touched the same lines: ${listed(touched)}.`, {
    hint: "Nothing was changed. If a later save changed them, undo that one first. Otherwise read those files with memory_read and fix the lines by hand with memory_supersede or memory_str_replace.",
    details: { save_id: saveId, lines: touched.slice(0, 50) },
  });
}

/**
 * Closed lines whose successors do not lead to a current line. A line is never its own successor: copies of one text
 * written on one day in several files share an id, so a folded copy can carry its own id in superseded_by.
 */
function dangling(files: ReadonlyMap<string, string>, today: string): StoredLine[] {
  if (![...files.values()].some((c) => c.includes("superseded_by:"))) return [];
  const lines = [...new MemoryView([...files].map(([path, content]) => ({ path, content, version: "" })), today).all()];
  const byId = new Map<string, StoredLine[]>();
  for (const l of lines) byId.set(l.fact.id, [...(byId.get(l.fact.id) ?? []), l]);
  const leads = (from: StoredLine): boolean => {
    const seen = new Set([from]);
    const queue = [from];
    for (let l = queue.pop(); l; l = queue.pop()) {
      if (l !== from && l.open) return true;
      for (const n of byId.get(l.fact.supersededBy ?? "") ?? []) {
        if (seen.has(n)) continue;
        seen.add(n);
        queue.push(n);
      }
    }
    return false;
  };
  return lines.filter((l) => l.fact.supersededBy && !leads(l));
}

/** The tidies that folded these lines, newest first, from the tidy logs of the months in which the lines were closed. */
async function foldedBy(lines: StoredLine[], read: (path: string) => Promise<string | undefined>): Promise<string[]> {
  const logs = [...new Set(lines.flatMap((l) => (l.fact.until ? [tidyLogPath(new Date(`${l.fact.until}T00:00:00Z`))] : [])))].sort().reverse().slice(0, 3);
  const ids: string[] = [];
  for (const path of logs) {
    const entries = logEntries(await read(path).catch(() => undefined)).reverse();
    for (const l of lines) {
      const by = entries.find((e) => e.save_id && e.folded.some((f) => f.path === l.path && f.id === l.fact.id && f.into.id === l.fact.supersededBy))?.save_id;
      if (by && !ids.includes(by)) ids.push(by);
    }
  }
  return ids.sort((a, b) => (a.slice(0, 13) < b.slice(0, 13) ? 1 : -1));
}

function refuseStranding(saveId: string, lines: StoredLine[], first: string[]): never {
  const touched = lines.map((l) => describe(l.path, l.fact.raw, l.fact.line, `it was closed in favour of ${l.fact.supersededBy}, and this undo would leave no current line in its place`));
  const them = first.slice(0, 5).map((id) => `memory_undo with save_id "${id}"`).join(", then ");
  throw new MemoryError("VERSION_CONFLICT", `${saveId} was not undone, because a later change closed other lines in favour of the ones it wrote: ${listed(touched)}.`, {
    hint: them
      ? `Nothing was changed. The nightly tidy folded those lines. Undo that first: call ${them}. Then undo ${saveId}.`
      : `Nothing was changed. Undo the later change first (the last commit to that file in the memory repository names its save_id), then undo ${saveId}.`,
    details: { save_id: saveId, lines: touched.slice(0, 50), ...(first.length > 0 ? { undo_first: first } : {}) },
  });
}

/** `read` gets a log file of the memory repository; it is only used to say which later change is in the way. */
export async function planUndo(
  target: SaveRecord,
  snap: Snapshot,
  id: string,
  who: { ts: string; client: string; user: string },
  read: (path: string) => Promise<string | undefined>,
): Promise<Change> {
  // Before anything is compared: a file that could not be read would look deleted.
  assertRead(snap, target.files.map((f) => f.path));
  const contents = new Map(snap.files.map((f) => [f.path, f.content]));
  const touched: TouchedLine[] = [];
  const files: FileRecord[] = [];
  const out: Change["files"] = [];
  const after = new Map(contents);

  for (const f of target.files) {
    const now = contents.get(f.path);
    if (f.after === null) {
      // The change deleted this file (an undo of the save that created it): bring it back whole.
      if (now !== undefined) {
        touched.push(describe(f.path, "", null, "the file exists again"));
        continue;
      }
      const content = f.changes.map((c) => c.old ?? "").join("\n");
      const d = new Draft(f.path, null, content);
      files.push(await fileRecord(d));
      out.push({ path: f.path, content });
      after.set(f.path, content);
      continue;
    }
    if (now === undefined) {
      for (const c of f.changes) if (!c.meta && c.new?.trim()) touched.push(describe(f.path, c.new, null, "the file was deleted"));
      if (f.changes.every((c) => c.meta || !c.new?.trim())) touched.push(describe(f.path, "", null, "the file was deleted"));
      continue;
    }
    const exact = (await gitBlobSha(now)) === f.after;
    if (exact && f.before === null) {
      files.push(await fileRecord(new Draft(f.path, now), true));
      out.push({ path: f.path, content: null });
      after.delete(f.path);
      continue;
    }
    const d = new Draft(f.path, now);
    const missing = d.revert(f.changes, exact);
    if (missing.length > 0) {
      for (const c of missing) touched.push(describe(f.path, c.new ?? "", c.line, "this line was edited, replaced or removed"));
      continue;
    }
    if (exact && (await gitBlobSha(d.content)) !== f.before) {
      throw new MemoryError("INVALID_FORMAT", `The record of ${target.id} does not match ${f.path}, so it cannot be undone.`, {
        hint: "Nothing was changed. The file's history in the memory repository has every earlier version.",
      });
    }
    // A line the change only relied on leaves nothing to write in this file.
    if (d.changed) {
      out.push({ path: f.path, content: d.content });
      after.set(f.path, d.content);
    }
    files.push(await fileRecord(d));
  }
  if (touched.length > 0) refuse(target.id, touched);

  // Taking a line away must not leave another closed with no current successor. One that was so before is not our doing.
  const today = who.ts.slice(0, 10);
  const left = dangling(after, today);
  if (left.length > 0) {
    const key = (l: StoredLine): string => `${l.path}\n${l.fact.raw}`;
    const had = new Set(dangling(contents, today).map(key));
    const broken = left.filter((l) => !had.has(key(l)));
    if (broken.length > 0) refuseStranding(target.id, broken, await foldedBy(broken, read));
  }

  return {
    record: {
      schema: SAVE_SCHEMA_ID,
      id,
      kind: "undo",
      ...who,
      summary: `Undo ${target.id}`,
      undoes: target.id,
      results: target.results.map((r) => ({ ...r, action: r.action.startsWith("undid ") ? r.action.slice(6) : `undid ${r.action}` })),
      files,
    },
    files: out,
  };
}
