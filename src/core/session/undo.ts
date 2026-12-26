// Reverses one automatic change with a new commit. If the files are as the change left them, they come back byte for
// byte. If they have been edited since, only this change's own lines are put back, and if any of those lines was
// edited the undo is refused and says which.
import { gitBlobSha } from "../../store/memory.ts";
import { parseFactLine } from "../format.ts";
import { MemoryError, type Snapshot } from "../types.ts";
import { Draft } from "./lines.ts";
import { fileRecord, type Change, type FileRecord, type SaveRecord, SAVE_SCHEMA_ID } from "./record.ts";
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

function refuse(saveId: string, touched: TouchedLine[]): never {
  const list = touched.slice(0, 5).map((t) => `${t.path}${t.id ? ` ${t.id}` : ""}: ${t.why}`).join("; ");
  throw new MemoryError("VERSION_CONFLICT", `${saveId} was not undone, because later edits touched the same lines: ${list}.`, {
    hint: "Nothing was changed. Read those files with memory_read and fix the lines by hand with memory_supersede or memory_str_replace.",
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

export async function planUndo(target: SaveRecord, snap: Snapshot, id: string, who: { ts: string; client: string; user: string }): Promise<Change> {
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
    if (broken.length > 0) refuse(target.id, broken.map((l) => describe(l.path, l.fact.raw, l.fact.line, `it was closed in favour of ${l.fact.supersededBy}, and this undo would leave no current line in its place`)));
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
