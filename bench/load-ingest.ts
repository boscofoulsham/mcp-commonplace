// Loads the ingest benchmark (DESIGN 7.11): the numbered note fixtures under bench/ingest, the gold
// facts and the negative spans. Fixtures split dev/test by the hash of the file name, the same rule
// the queries use. Only the fixtures of the requested splits are read, so a dev run never touches a
// test note. Every label is checked against the data: a gold file or negative text that is not in
// the fixture, or a memory line that is not in the corpus, fails loudly with the label's line.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { MatchClass } from "../src/core/ingest/types.ts";
import type { Snapshot } from "../src/core/types.ts";
import { BenchDataError, parseJsonl } from "./load.ts";
import type { Split } from "./split.ts";

export const IngestGoldSchema = z.strictObject({
  file: z.string().min(1),
  fact: z.string().min(1),
  must_contain: z.array(z.string().min(1)).min(1),
  class: z.enum(["duplicate", "update", "contradiction", "new"]),
  memory: z.strictObject({ path: z.string().min(1), contains: z.string().min(1) }).optional(),
  target_path: z.string().min(1).optional(),
  provenance: z.enum(["stated", "inferred", "observed"]),
  source_note: z.string().optional(),
});

export const IngestNegativeSchema = z.strictObject({
  file: z.string().min(1),
  text: z.string().min(1),
  why: z.string().optional(),
});

export interface IngestGold {
  file: string;
  fact: string;
  mustContain: string[];
  class: MatchClass;
  /** The memory line a duplicate, update or contradiction points at. */
  memory?: { path: string; contains: string };
  /** The file a new fact should go to. */
  targetPath?: string;
  provenance: "stated" | "inferred" | "observed";
}

export interface IngestNegative {
  file: string;
  text: string;
}

export interface IngestFixture {
  file: string;
  split: Split;
  text: string;
  gold: IngestGold[];
  negatives: IngestNegative[];
}

export interface IngestBench {
  fixtures: IngestFixture[];
}

/**
 * Note fixtures are "NN-name.ext" (round 1) or "t2-name.ext" (round 2); FIXTURES.md, gold.jsonl and
 * negatives.jsonl are not notes.
 */
const NUMBERED = /^(?:\d{2}|t2)-.+\.(json|md|txt)$/;

/**
 * Which split a note belongs to. Round 1 notes were split by a hash of the file name and measured
 * once; the rules were then improved using all of them, so they are all dev now. Round 2 notes
 * ("t2-") were written afterwards by a writer who never saw the code or round 1, and are the
 * held-out test set.
 */
export function ingestSplitOf(file: string): Split {
  return file.startsWith("t2-") ? "test" : "dev";
}

function fileHasText(content: string, needle: string): boolean {
  return content.toLowerCase().includes(needle.toLowerCase());
}

/**
 * Reads the fixtures of the given splits and their labels. `snapshot` is the corpus the memory
 * labels are checked against.
 */
export async function loadIngestBench(root: string, snapshot: Snapshot, splits: Split[]): Promise<IngestBench> {
  const dir = join(root, "ingest");
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => NUMBERED.test(n)).sort();
  } catch {
    throw new BenchDataError(`${dir} does not exist`);
  }
  if (names.length === 0) throw new BenchDataError(`no numbered note fixtures under ${dir}`);
  const gold = parseJsonl("ingest/gold.jsonl", await readFile(join(dir, "gold.jsonl"), "utf8"), IngestGoldSchema);
  const negatives = parseJsonl("ingest/negatives.jsonl", await readFile(join(dir, "negatives.jsonl"), "utf8"), IngestNegativeSchema);
  for (const row of [...gold, ...negatives]) {
    if (!names.includes(row.file)) throw new BenchDataError(`ingest label for ${row.file}: no such fixture`);
  }
  const memory = new Map(snapshot.files.map((f) => [f.path, f.content]));
  const fixtures: IngestFixture[] = [];
  for (const file of names) {
    const split = ingestSplitOf(file);
    if (!splits.includes(split)) continue;
    const text = await readFile(join(dir, file), "utf8");
    const rows = gold.filter((g) => g.file === file);
    for (const g of rows) {
      const where = `ingest gold for ${file} (${JSON.stringify(g.fact)})`;
      if (g.class === "new" ? g.memory !== undefined : g.memory === undefined) {
        throw new BenchDataError(`${where}: ${g.class} facts ${g.class === "new" ? "must not" : "must"} name a memory line`);
      }
      if (g.memory && !fileHasText(memory.get(g.memory.path) ?? "", g.memory.contains)) {
        throw new BenchDataError(`${where}: memory label ${JSON.stringify(g.memory.contains)} is not in ${g.memory.path}`);
      }
    }
    const spans = negatives.filter((n) => n.file === file);
    for (const n of spans) {
      if (!text.includes(n.text)) throw new BenchDataError(`ingest negative for ${file}: ${JSON.stringify(n.text)} is not in the note`);
    }
    fixtures.push({
      file,
      split,
      text,
      gold: rows.map((g) => ({
        file,
        fact: g.fact,
        mustContain: g.must_contain,
        class: g.class,
        ...(g.memory ? { memory: g.memory } : {}),
        ...(g.target_path ? { targetPath: g.target_path } : {}),
        provenance: g.provenance,
      })),
      negatives: spans.map((n) => ({ file, text: n.text })),
    });
  }
  return { fixtures };
}
