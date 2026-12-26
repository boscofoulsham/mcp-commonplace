// Reverses one automatic change with a new commit. If the files are as the change left them, they come back byte for
// byte. If they have been edited since, only this change's own lines are put back, and if any of those lines was
// edited the undo is refused and says which.
import { gitBlobSha } from "../../store/memory.ts";
import { parseFactLine } from "../format.ts";
import { MemoryError, type Snapshot } from "../types.ts";
import { Draft, factsOf } from "./lines.ts";
import { fileRecord, type Change, type FileRecord, type SaveRecord, SAVE_SCHEMA_ID } from "./record.ts";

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

  // Taking a line away must not leave a later one pointing at nothing: it would be closed with no successor.
  const gone = new Set<string>();
  for (const f of target.files) for (const c of f.changes) if (c.old === null && c.new) gone.add(parseFactLine(c.new, 1)?.id ?? "");
  gone.delete("");
  if (gone.size > 0) {
    const ids = new Set<string>();
    const closed: Array<{ path: string; line: number; raw: string; by: string }> = [];
    for (const [path, content] of after) {
      if (!path.endsWith(".md") || (![...gone].some((x) => content.includes(x)) && !out.some((o) => o.path === path))) continue;
      for (const l of factsOf(content)) {
        ids.add(l.id);
        if (l.supersededBy && gone.has(l.supersededBy)) closed.push({ path, line: l.line, raw: l.raw, by: l.supersededBy });
      }
    }
    const dangling = closed.filter((c) => !ids.has(c.by));
    if (dangling.length > 0) refuse(target.id, dangling.map((c) => describe(c.path, c.raw, c.line, `it was later closed in favour of ${c.by}, which this undo would remove`)));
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
