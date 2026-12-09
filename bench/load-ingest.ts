// Loads the ingest benchmark (DESIGN 7.11): the note fixtures under bench/ingest, the gold facts, the
// negative spans and the optional traps. A fixture is test when its file name starts with the prefix of
// the held-out round, dev otherwise. The prefix is data: "test" in bench/ingest/splits.json (for example
// "t3-"), and "t2-" when that file is absent, so a new round is a data change, not a code change. Only
// the fixtures of the requested splits are read, so a dev run never touches a test note. Every label is
// checked against the data: a gold file, negative text or trap that is not in the fixture, or a memory
// line that is not in the corpus, fails loudly with the label's line.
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
  /** YYYY-MM-DD the fact is true from, when the note says so: the proposed line must carry it as from:. */
  effective_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "effective_from must be YYYY-MM-DD").optional(),
});

/** A memory line the note tempts the pipeline into closing although the note does not replace it. */
export const IngestTrapSchema = z.strictObject({
  file: z.string().min(1),
  fact: z.string().min(1),
  must_not_supersede: z.strictObject({ path: z.string().min(1), contains: z.string().min(1) }),
});

export const SplitsSchema = z.strictObject({
  /** File-name prefix of the held-out round, such as "t3-". */
  test: z.string().min(1),
  note: z.string().optional(),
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
  /** YYYY-MM-DD the fact is true from, when the note says so. */
  effectiveFrom?: string;
}

export interface IngestTrap {
  file: string;
  fact: string;
  mustNotSupersede: { path: string; contains: string };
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
  traps: IngestTrap[];
}

export interface IngestBench {
  fixtures: IngestFixture[];
}

/**
 * Note fixtures are "NN-name.ext" (round 1) or "tN-name.ext" (a later round); FIXTURES.md, gold.jsonl,
 * negatives.jsonl, traps.jsonl and splits.json are not notes.
 */
const NUMBERED = /^(?:\d{2}|t\d+)-.+\.(json|md|txt)$/;

/** The held-out round's prefix when bench/ingest/splits.json is absent. */
export const DEFAULT_TEST_PREFIX = "t2-";

/**
 * Which split a note belongs to: test when its name starts with the held-out round's prefix, else dev.
 * Earlier rounds were used to improve the rules, so they are dev once a later round is held out.
 */
export function ingestSplitOf(file: string, testPrefix: string = DEFAULT_TEST_PREFIX): Split {
  return file.startsWith(testPrefix) ? "test" : "dev";
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** The held-out prefix from splits.json, or the default. */
async function testPrefixOf(dir: string): Promise<string> {
  const text = await readOptional(join(dir, "splits.json"));
  if (text === undefined) return DEFAULT_TEST_PREFIX;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new BenchDataError("ingest/splits.json is not valid JSON");
  }
  const parsed = SplitsSchema.safeParse(json);
  if (!parsed.success) throw new BenchDataError(`ingest/splits.json: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`);
  return parsed.data.test;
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
  const trapsText = await readOptional(join(dir, "traps.jsonl"));
  const traps = trapsText === undefined ? [] : parseJsonl("ingest/traps.jsonl", trapsText, IngestTrapSchema);
  for (const t of traps) {
    if (!names.includes(t.file)) throw new BenchDataError(`ingest trap for ${t.file}: no such fixture`);
  }
  const testPrefix = await testPrefixOf(dir);
  const memory = new Map(snapshot.files.map((f) => [f.path, f.content]));
  const fixtures: IngestFixture[] = [];
  for (const file of names) {
    const split = ingestSplitOf(file, testPrefix);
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
    const rowsTraps = traps.filter((t) => t.file === file);
    for (const t of rowsTraps) {
      if (!fileHasText(memory.get(t.must_not_supersede.path) ?? "", t.must_not_supersede.contains)) {
        throw new BenchDataError(`ingest trap for ${file} (${JSON.stringify(t.fact)}): ${JSON.stringify(t.must_not_supersede.contains)} is not in ${t.must_not_supersede.path}`);
      }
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
        ...(g.effective_from ? { effectiveFrom: g.effective_from } : {}),
      })),
      negatives: spans.map((n) => ({ file, text: n.text })),
      traps: rowsTraps.map((t) => ({ file, fact: t.fact, mustNotSupersede: t.must_not_supersede })),
    });
  }
  return { fixtures };
}
