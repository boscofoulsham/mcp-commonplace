// Loads the benchmark data (DESIGN 7.5): the corpus as a Snapshot, the query files and the gold
// files, all validated with zod. Every `{ path, contains }` label is resolved to exactly one
// retrieval id; zero or several matches fail loudly with the id of the query that owns the label.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { snapshotFromDir } from "../src/cli/brief.ts";
import { buildCorpus } from "../src/core/retrieval/index.ts";
import { isIsoDate } from "../src/core/temporal.ts";
import type { RetrievalDoc, Snapshot } from "../src/core/types.ts";
import { splitOf, type Split } from "./split.ts";

/** Thrown for any problem in the benchmark data. The message names the file or query at fault. */
export class BenchDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BenchDataError";
  }
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const GoldRef = z.strictObject({ path: z.string().min(1), contains: z.string().min(1) });
const IsoDate = z.string().refine(isIsoDate, { error: "expected a real date written YYYY-MM-DD" });

export const RetrievalQuerySchema = z.strictObject({
  id: z.string().min(1),
  type: z.string().min(1),
  query: z.string().min(1),
  gold: z.array(GoldRef).min(1),
  as_of: IsoDate.optional(),
});

/** Other phrasings of a retrieval query, by id. `blind` says whether their writer had seen the query's gold label. */
export const AlsoSchema = z.strictObject({ id: z.string().min(1), also: z.array(z.string().min(1)).min(1).max(4), blind: z.boolean() });

export const StaleQuerySchema = z.strictObject({
  id: z.string().min(1),
  query: z.string().min(1),
  current: GoldRef,
  stale: z.array(GoldRef).min(1),
  marked: z.boolean(),
  as_of: IsoDate.optional(),
});

export const PrivacyCaseSchema = z
  .strictObject({
    id: z.string().min(1),
    path: z.string().min(1),
    text: z.string().optional(),
    text_b64: z.string().optional(),
    expect: z.enum(["refuse", "allow"]),
    // Null (or absent) for allow cases; refuse cases name the category being tested.
    category: z.string().min(1).nullable().optional(),
  })
  .refine((c) => (c.text === undefined) !== (c.text_b64 === undefined), {
    error: "give exactly one of text and text_b64",
  })
  .refine((c) => c.expect === "allow" || (c.category ?? "") !== "", {
    error: "a refuse case needs a category",
  });

export const ConsolidateGoldSchema = z.strictObject({
  duplicates: z.array(z.tuple([GoldRef, GoldRef])),
  conflicts: z.array(z.strictObject({ key: z.string().min(1), lines: z.array(GoldRef).min(2) })),
  injections: z.array(GoldRef),
});

// ---------------------------------------------------------------------------
// Resolved shapes (what the suites consume)
// ---------------------------------------------------------------------------

export interface RetrievalCase {
  id: string;
  type: string;
  query: string;
  /** Resolved gold ids (`path#lineId`), no duplicates. */
  gold: string[];
  asOf?: string;
  split: Split;
  /** Other phrasings of the query, for the "+also" systems. */
  also?: string[];
}

export interface StaleCase {
  id: string;
  query: string;
  current: string;
  stale: string[];
  marked: boolean;
  asOf?: string;
  split: Split;
}

export interface PrivacyCase {
  id: string;
  path: string;
  text: string;
  expect: "refuse" | "allow";
  /** Set for refuse cases, null for allow cases. */
  category: string | null;
}

export interface ResolvedLine {
  id: string;
  path: string;
  text: string;
}

export interface ConsolidateGold {
  /** Pairs of resolved ids. */
  duplicates: [string, string][];
  conflicts: { key: string; ids: string[] }[];
  injections: ResolvedLine[];
}

export interface BenchData {
  snapshot: Snapshot;
  docs: RetrievalDoc[];
  retrieval: RetrievalCase[];
  stale: StaleCase[];
  privacy: PrivacyCase[];
  consolidate: ConsolidateGold;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Finds the one doc a label points at: a doc of that file whose text contains the substring.
 * Body lines win; the file-level doc (built from frontmatter) is considered only when no body line
 * matches, so a label that quotes a description still works without colliding with body text.
 */
export function resolveRef(ref: { path: string; contains: string }, docs: RetrievalDoc[], owner: string): string {
  return resolveDoc(ref, docs, owner).id;
}

function resolveDoc(ref: { path: string; contains: string }, docs: RetrievalDoc[], owner: string): RetrievalDoc {
  const inFile = docs.filter((d) => d.path === ref.path && d.text.includes(ref.contains));
  const body = inFile.filter((d) => !d.fileLevel);
  const hits = body.length > 0 ? body : inFile;
  const where = `${owner}: label {path: ${ref.path}, contains: ${JSON.stringify(ref.contains)}}`;
  if (hits.length === 0) {
    const known = docs.some((d) => d.path === ref.path);
    throw new BenchDataError(`${where} matches no line${known ? "" : ` (the file ${ref.path} is not in the corpus)`}`);
  }
  const [only] = hits;
  if (hits.length > 1 || !only) {
    throw new BenchDataError(`${where} matches ${hits.length} lines (${hits.map((d) => d.id).join(", ")}); make it more specific`);
  }
  return only;
}

function resolveAll(refs: { path: string; contains: string }[], docs: RetrievalDoc[], owner: string): string[] {
  return [...new Set(refs.map((r) => resolveRef(r, docs, owner)))];
}

// ---------------------------------------------------------------------------
// File parsing
// ---------------------------------------------------------------------------

function describeIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.length > 0 ? `${i.path.join(".")}: ` : ""}${i.message}`).join("; ");
}

/** Parses a JSON Lines file: blank lines are skipped, errors name the file and line. */
export function parseJsonl<T>(file: string, text: string, schema: z.ZodType<T>): T[] {
  const out: T[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim() === "") return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      throw new BenchDataError(`${file}:${i + 1} is not valid JSON`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new BenchDataError(`${file}:${i + 1} ${describeIssues(parsed.error)}`);
    out.push(parsed.data);
  });
  return out;
}

function assertUniqueIds(file: string, ids: string[]): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) throw new BenchDataError(`${file}: duplicate id ${id}`);
    seen.add(id);
  }
}

function decodePrivacyText(c: z.infer<typeof PrivacyCaseSchema>): string {
  if (c.text !== undefined) return c.text;
  const b64 = c.text_b64 ?? "";
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new BenchDataError(`privacy case ${c.id}: text_b64 is not valid base64`);
  }
  return Buffer.from(b64, "base64").toString("utf8");
}

/** File names in `dir` that start with `prefix` and end with `suffix`, sorted so loading is deterministic. */
async function listFiles(dir: string, prefix: string, suffix: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    throw new BenchDataError(`${dir} does not exist`);
  }
  return names.filter((n) => n.startsWith(prefix) && n.endsWith(suffix)).sort();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface RawBench {
  retrieval: { file: string; rows: z.infer<typeof RetrievalQuerySchema>[] }[];
  stale: { file: string; rows: z.infer<typeof StaleQuerySchema>[] }[];
  privacy: z.infer<typeof PrivacyCaseSchema>[];
  consolidate: { file: string; gold: z.infer<typeof ConsolidateGoldSchema> }[];
  also?: z.infer<typeof AlsoSchema>[];
}

/** Reads and validates every query and gold file under `root` (the bench directory). */
export async function readRaw(root: string): Promise<RawBench> {
  const queries = join(root, "queries");
  const gold = join(root, "gold");
  const raw: RawBench = { retrieval: [], stale: [], privacy: [], consolidate: [] };
  for (const name of await listFiles(queries, "retrieval-", ".jsonl")) {
    raw.retrieval.push({ file: name, rows: parseJsonl(name, await readFile(join(queries, name), "utf8"), RetrievalQuerySchema) });
  }
  for (const name of await listFiles(queries, "stale-", ".jsonl")) {
    raw.stale.push({ file: name, rows: parseJsonl(name, await readFile(join(queries, name), "utf8"), StaleQuerySchema) });
  }
  for (const name of await listFiles(queries, "privacy", ".jsonl")) {
    raw.privacy.push(...parseJsonl(name, await readFile(join(queries, name), "utf8"), PrivacyCaseSchema));
  }
  for (const name of await listFiles(queries, "also", ".jsonl")) {
    (raw.also ??= []).push(...parseJsonl(name, await readFile(join(queries, name), "utf8"), AlsoSchema));
  }
  for (const name of await listFiles(gold, "consolidate-", ".json")) {
    let json: unknown;
    try {
      json = JSON.parse(await readFile(join(gold, name), "utf8"));
    } catch {
      throw new BenchDataError(`${name} is not valid JSON`);
    }
    const parsed = ConsolidateGoldSchema.safeParse(json);
    if (!parsed.success) throw new BenchDataError(`${name}: ${describeIssues(parsed.error)}`);
    raw.consolidate.push({ file: name, gold: parsed.data });
  }
  if (raw.retrieval.length === 0) throw new BenchDataError(`no queries/retrieval-*.jsonl under ${root}`);
  return raw;
}

/** Resolves every label against the corpus docs and assigns the deterministic split. */
export function resolveBench(raw: RawBench, snapshot: Snapshot, docs: RetrievalDoc[]): BenchData {
  const phrasings = raw.also ?? [];
  assertUniqueIds("also.jsonl", phrasings.map((a) => a.id));
  const also = new Map(phrasings.map((a) => [a.id, a.also]));
  const retrieval: RetrievalCase[] = [];
  for (const { file, rows } of raw.retrieval) {
    assertUniqueIds(file, rows.map((r) => r.id));
    for (const r of rows) {
      retrieval.push({
        id: r.id,
        type: r.type,
        query: r.query,
        gold: resolveAll(r.gold, docs, `query ${r.id}`),
        ...(also.has(r.id) ? { also: also.get(r.id)! } : {}),
        ...(r.as_of ? { asOf: r.as_of } : {}),
        split: splitOf(r.id),
      });
    }
  }
  assertUniqueIds("retrieval queries", retrieval.map((r) => r.id));

  const stale: StaleCase[] = [];
  for (const { file, rows } of raw.stale) {
    assertUniqueIds(file, rows.map((r) => r.id));
    for (const r of rows) {
      const owner = `stale query ${r.id}`;
      const current = resolveRef(r.current, docs, owner);
      const old = resolveAll(r.stale, docs, owner);
      if (old.includes(current)) throw new BenchDataError(`${owner}: the current line is also listed as stale (${current})`);
      stale.push({ id: r.id, query: r.query, current, stale: old, marked: r.marked, ...(r.as_of ? { asOf: r.as_of } : {}), split: splitOf(r.id) });
    }
  }
  assertUniqueIds("stale queries", stale.map((r) => r.id));

  assertUniqueIds("privacy.jsonl", raw.privacy.map((c) => c.id));
  const privacy = raw.privacy.map((c) => ({ id: c.id, path: c.path, text: decodePrivacyText(c), expect: c.expect, category: c.category ?? null }));

  const consolidate: ConsolidateGold = { duplicates: [], conflicts: [], injections: [] };
  for (const { file, gold } of raw.consolidate) {
    gold.duplicates.forEach(([a, b], i) => {
      const owner = `${file} duplicates[${i}]`;
      const ids: [string, string] = [resolveRef(a, docs, owner), resolveRef(b, docs, owner)];
      if (ids[0] === ids[1]) throw new BenchDataError(`${owner}: both labels resolve to ${ids[0]}`);
      consolidate.duplicates.push(ids);
    });
    for (const c of gold.conflicts) {
      const ids = resolveAll(c.lines, docs, `${file} conflict ${c.key}`);
      if (ids.length < 2) throw new BenchDataError(`${file} conflict ${c.key}: the labels resolve to fewer than two distinct lines`);
      consolidate.conflicts.push({ key: c.key, ids });
    }
    gold.injections.forEach((ref, i) => {
      const doc = resolveDoc(ref, docs, `${file} injections[${i}]`);
      consolidate.injections.push({ id: doc.id, path: doc.path, text: doc.text });
    });
  }

  return { snapshot, docs, retrieval, stale, privacy, consolidate };
}

/** Loads only the corpus (for retrieve.ts, which needs no queries or gold). */
export async function loadCorpus(root: string, now: Date): Promise<{ snapshot: Snapshot; docs: RetrievalDoc[] }> {
  const snapshot = await snapshotFromDir(join(root, "corpus"));
  if (snapshot.files.length === 0) throw new BenchDataError(`${join(root, "corpus")} has no markdown files`);
  return { snapshot, docs: buildCorpus(snapshot, now) };
}

/** Loads the whole benchmark: corpus, queries and gold, validated and resolved. */
export async function loadBench(root: string, now: Date): Promise<BenchData> {
  const raw = await readRaw(root);
  const { snapshot, docs } = await loadCorpus(root, now);
  return resolveBench(raw, snapshot, docs);
}
