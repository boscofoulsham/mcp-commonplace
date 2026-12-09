// Consolidation (DESIGN 7.6): a deterministic "sleep-time" pass over a snapshot. No model is called.
// It finds near-duplicate lines, same-key conflicts, lines past review and likely updates, and
// reports them; patch.ts turns the safe subset into edits and report.ts into words for a human.
// Runtime-agnostic: no Node or Workers imports.
import { parseMemoryFile } from "../format.ts";
import { isMemoryPath, sectionOf } from "../paths.ts";
import { isFactStale, isFileStale, reviewWindowDays } from "../staleness.ts";
import { currentByKey, isCurrentAt, isoDay } from "../temporal.ts";
import type { Embedder, FactLine, Frontmatter, Snapshot } from "../types.ts";
import { compatibleValues, cosine, lexicalSimilarity, prepare, sameValues, similarPairs, type Prepared } from "./similarity.ts";
import type {
  ConsolidationReport,
  DuplicatePair,
  KeyConflict,
  LineRef,
  StaleItem,
  SupersedeCandidate,
} from "./types.ts";

export type * from "./types.ts";

/**
 * Lexical duplicate threshold on the mean of token Jaccard and trigram Dice. At 0.72 a line that
 * differs from another by one word in six (Jaccard 0.67, Dice about 0.8) is reported, while two
 * lines that share a subject and differ in the thing said ("uses Stripe" and "uses Adyen", about
 * 0.65) are not. Raise it for fewer, surer pairs.
 */
export const LEXICAL_THRESHOLD = 0.72;

/**
 * Embedding cosine threshold, tuned on the benchmark's slice A gold labels (people, topics) and
 * reported on slice B (areas, projects). Measured with bge-small-en-v1.5: true paraphrase duplicates
 * in that corpus span about 0.65 to 0.99, related-but-different lines about 0.75 to 0.9, so no
 * threshold separates them cleanly. 0.88 is the lowest value where slice A precision stayed at or
 * above 0.4; lower values doubled the false pairs for one extra true pair. A missed paraphrase costs
 * nothing, a wrong "duplicate" costs a reviewer's attention.
 */
export const DENSE_THRESHOLD = 0.88;

/** Lines with fewer stemmed tokens than this are only duplicates when their text is identical: two or three words are too short to judge by overlap. */
export const MIN_LEXICAL_TOKENS = 3;

/**
 * The score is the mean of Jaccard and Dice and Dice is at most 1, so a pair at the lexical
 * threshold s has Jaccard of at least 2s - 1. Blocking uses that bound, which makes it lossless for
 * thresholds of 0.65 and above; below that the floor applies and pairs with Jaccard under it are not considered.
 */
export const MIN_BLOCK_JACCARD = 0.3;

/** Unkeyed lines are a possible update when the words other than numbers, dates and negations overlap by at least this much (Jaccard). */
export const SUPERSEDE_CONTENT_JACCARD = 0.75;
/** ...and share at least this many such words, so a single shared name never qualifies. */
export const SUPERSEDE_MIN_SHARED = 2;

const EMBED_BATCH = 64;

interface Entry {
  ref: LineRef;
  fact: FactLine;
  prep: Prepared;
}

const RANK: Record<string, number> = { stated: 3, observed: 2, inferred: 1 };

/** The date a line counts from, for comparing ages. */
export function dateOf(fact: Pick<FactLine, "at" | "from">): string {
  return fact.from ?? fact.at ?? "";
}

/** The better line to keep: stated over observed over inferred, newer over older, longer, then the earlier position (so the result is stable). */
function better(a: Entry, b: Entry): Entry {
  const byTag = (RANK[a.fact.tag ?? ""] ?? 0) - (RANK[b.fact.tag ?? ""] ?? 0);
  if (byTag !== 0) return byTag > 0 ? a : b;
  const da = dateOf(a.fact);
  const db = dateOf(b.fact);
  if (da !== db) return da > db ? a : b;
  if (a.fact.text.length !== b.fact.text.length) return a.fact.text.length > b.fact.text.length ? a : b;
  return compareRefs(a.ref, b.ref) <= 0 ? a : b;
}

function compareRefs(a: LineRef, b: LineRef): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line;
}

function makeRef(path: string, f: FactLine): LineRef {
  const ref: LineRef = { path, line: f.line, lineId: f.id, text: f.text };
  if (f.at) ref.at = f.at;
  return ref;
}

interface ScannedFile {
  path: string;
  fm: Frontmatter;
  parsed: ReturnType<typeof parseMemoryFile>;
  /** Fact lines outside a History section: history is a record of the past, not a claim about now. */
  facts: FactLine[];
}

function scan(snapshot: Snapshot): ScannedFile[] {
  const out: ScannedFile[] = [];
  for (const file of [...snapshot.files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    if (!file.path.endsWith(".md") || !isMemoryPath(file.path)) continue;
    const parsed = parseMemoryFile(file.content);
    const facts = parsed.facts.filter((f) => f.section?.trim().toLowerCase() !== "history");
    out.push({ path: file.path, fm: parsed.frontmatter, parsed, facts });
  }
  return out;
}

/** How the review window is named in a reason: "areas/ facts", "profile facts". */
function reviewWindowLabel(path: string): string {
  const section = sectionOf(path);
  return section === "profile" || section === "preferences" ? `${section} facts` : `${section}/ facts`;
}

/** Embeds every text in batches and returns vectors in order. */
async function embedAll(embedder: Embedder, texts: string[]): Promise<Float32Array[]> {
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    out.push(...(await embedder.embed(texts.slice(i, i + EMBED_BATCH), "passage")));
  }
  return out;
}

async function findDuplicates(
  entries: Entry[],
  opts: { embedder?: Embedder; lexicalThreshold: number; denseThreshold: number },
): Promise<{ pairs: DuplicatePair[]; candidates: number }> {
  // Identical lines (after case and spacing) form a group; only the best of each group goes on to
  // blocking, and the others are paired with it. This keeps a pile of copies from costing n squared.
  const groups = new Map<string, Entry[]>();
  for (const e of entries) {
    const g = groups.get(e.prep.norm);
    if (g) g.push(e);
    else groups.set(e.prep.norm, [e]);
  }
  const reps: Entry[] = [];
  const candidates = new Map<string, [Entry, Entry]>();
  for (const g of groups.values()) {
    const rep = g.reduce(better);
    reps.push(rep);
    for (const e of g) if (e !== rep) candidates.set(`${e.ref.path}:${e.ref.line}`, [e, rep]);
  }

  // Lexical candidates by prefix-filter blocking over lines long enough to judge.
  const minJaccard = Math.max(MIN_BLOCK_JACCARD, 2 * opts.lexicalThreshold - 1);
  const long = reps.filter((e) => e.prep.set.size >= MIN_LEXICAL_TOKENS);
  for (const [i, j] of similarPairs(long.map((e) => e.prep.set), minJaccard)) {
    const a = long[i];
    const b = long[j];
    if (a && b) candidates.set(`${a.ref.path}:${a.ref.line}|${b.ref.path}:${b.ref.line}`, [a, b]);
  }

  // Dense candidates: every pair of representatives by cosine. Embedding the lines costs far more than this loop.
  let vectors: Map<Entry, Float32Array> | undefined;
  if (opts.embedder) {
    const vs = await embedAll(opts.embedder, reps.map((e) => e.fact.text));
    vectors = new Map(reps.map((e, k) => [e, vs[k] ?? new Float32Array(0)]));
    for (let i = 0; i < reps.length; i++) {
      const a = reps[i];
      const va = a && vectors.get(a);
      if (!a || !va) continue;
      for (let j = i + 1; j < reps.length; j++) {
        const b = reps[j];
        const vb = b && vectors.get(b);
        if (!b || !vb) continue;
        if (cosine(va, vb) >= opts.denseThreshold) {
          const [x, y] = compareRefs(a.ref, b.ref) <= 0 ? [a, b] : [b, a];
          candidates.set(`${x.ref.path}:${x.ref.line}|${y.ref.path}:${y.ref.line}`, [x, y]);
        }
      }
    }
  }

  const pairs: DuplicatePair[] = [];
  const seen = new Set<string>();
  for (const [a0, b0] of candidates.values()) {
    const [a, b] = compareRefs(a0.ref, b0.ref) <= 0 ? [a0, b0] : [b0, a0];
    const id = `${a.ref.path}:${a.ref.line}|${b.ref.path}:${b.ref.line}`;
    if (seen.has(id)) continue;
    seen.add(id);
    if (!compatibleValues(a.prep, b.prep)) continue;
    const exact = a.prep.norm === b.prep.norm;
    const lexical = exact || (a.prep.set.size >= MIN_LEXICAL_TOKENS && b.prep.set.size >= MIN_LEXICAL_TOKENS)
      ? lexicalSimilarity(a.prep, b.prep)
      : 0;
    const va = vectors?.get(a);
    const vb = vectors?.get(b);
    const dense = va && vb ? cosine(va, vb) : 0;
    const lexPass = lexical >= opts.lexicalThreshold;
    const densePass = va !== undefined && vb !== undefined && dense >= opts.denseThreshold;
    if (!lexPass && !densePass) continue;
    const keep = better(a, b);
    pairs.push({
      a: a.ref,
      b: b.ref,
      similarity: lexPass ? lexical : dense,
      method: lexPass && densePass ? "both" : lexPass ? "lexical" : "dense",
      keep: keep.ref,
    });
  }
  pairs.sort((x, y) => y.similarity - x.similarity || compareRefs(x.a, y.a) || compareRefs(x.b, y.b));
  return { pairs, candidates: candidates.size };
}

function findConflicts(files: ScannedFile[], today: string): KeyConflict[] {
  const byKey = new Map<string, LineRef[]>();
  for (const file of files) {
    for (const [key, facts] of currentByKey(file.facts, today)) {
      const list = byKey.get(key) ?? [];
      for (const f of facts) list.push(makeRef(file.path, f));
      byKey.set(key, list);
    }
  }
  return [...byKey]
    .filter(([, lines]) => lines.length > 1)
    .map(([key, lines]) => ({ key, lines: lines.sort(compareRefs) }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
}

function staleReason(fact: FactLine, file: ScannedFile): string {
  const review = file.fm.review_after;
  if (review) return `This file's review date (${review}) has passed and this line is not newer than it.`;
  const days = reviewWindowDays(file.path);
  const label = reviewWindowLabel(file.path);
  if (fact.at) return `${label} are reviewed after ${days} days; this line is from ${fact.at}.`;
  return `${label} are reviewed after ${days} days; this line has no date, so the file's updated date (${file.fm.updated ?? "unknown"}) is used.`;
}

function findStale(files: ScannedFile[], now: Date, isCurrent: (f: FactLine) => boolean): StaleItem[] {
  const out: StaleItem[] = [];
  for (const file of files) {
    if (isFileStale(file.parsed, file.path, now)) {
      const review = file.fm.review_after;
      const updated = file.fm.updated;
      const reason = review
        ? `This file's review date (${review}) has passed and the file has not been updated since.`
        : `${reviewWindowLabel(file.path)} are reviewed after ${reviewWindowDays(file.path)} days; this file ${
            updated ? `was last updated on ${updated}` : "has not been updated recently"
          }.`;
      out.push({ ref: { path: file.path, line: 1, lineId: "file", text: file.fm.description || file.fm.name || file.path }, reason });
    }
    for (const f of file.facts) {
      if (isCurrent(f) && isFactStale(f, file.fm, file.path, now)) out.push({ ref: makeRef(file.path, f), reason: staleReason(f, file) });
    }
  }
  return out;
}

/**
 * Unkeyed lines about the same subject with a different number or date: probably an update that was
 * appended instead of replacing the old line. Conservative on purpose: both lines must carry a value,
 * the values must differ, the negation must match, the subject words must overlap strongly, and the
 * two lines must have different dates (the older one is named first). Anything less is not reported.
 */
function findSupersedeCandidates(entries: Entry[]): SupersedeCandidate[] {
  const pool = new Map<string, Entry>();
  for (const e of entries) {
    if (e.fact.key || !dateOf(e.fact) || e.prep.values.size === 0 || e.prep.content.size < SUPERSEDE_MIN_SHARED) continue;
    // Identical lines add nothing here; keep one of each.
    const have = pool.get(e.prep.norm);
    pool.set(e.prep.norm, have ? better(have, e) : e);
  }
  const list = [...pool.values()];
  const out: SupersedeCandidate[] = [];
  for (const [i, j] of similarPairs(list.map((e) => e.prep.content), SUPERSEDE_CONTENT_JACCARD)) {
    const a = list[i];
    const b = list[j];
    if (!a || !b || sameValues(a.prep, b.prep) || a.prep.negated !== b.prep.negated) continue;
    const da = dateOf(a.fact);
    const db = dateOf(b.fact);
    if (da === db) continue;
    let shared = 0;
    for (const t of a.prep.content) if (b.prep.content.has(t)) shared++;
    if (shared < SUPERSEDE_MIN_SHARED) continue;
    const [older, newer] = da < db ? [a, b] : [b, a];
    out.push({ older: older.ref, newer: newer.ref, similarity: shared / (a.prep.content.size + b.prep.content.size - shared) });
  }
  return out.sort((x, y) => y.similarity - x.similarity || compareRefs(x.older, y.older) || compareRefs(x.newer, y.newer));
}

export interface ConsolidateOptions {
  now: Date;
  embedder?: Embedder;
  /** Default LEXICAL_THRESHOLD. */
  lexicalThreshold?: number;
  /** Default DENSE_THRESHOLD. */
  denseThreshold?: number;
}

export async function consolidate(snapshot: Snapshot, opts: ConsolidateOptions): Promise<ConsolidationReport> {
  const lexicalThreshold = opts.lexicalThreshold ?? LEXICAL_THRESHOLD;
  const denseThreshold = opts.denseThreshold ?? DENSE_THRESHOLD;
  const today = isoDay(opts.now);
  const files = scan(snapshot);

  // Current lines only: closed (until passed), not yet started, or replaced lines are history.
  const isCurrent = (f: FactLine): boolean => !f.supersededBy && isCurrentAt(f, today);
  const entries: Entry[] = [];
  for (const file of files) {
    for (const f of file.facts) {
      if (isCurrent(f)) entries.push({ ref: makeRef(file.path, f), fact: f, prep: prepare(f.text) });
    }
  }

  const dup = await findDuplicates(entries, { embedder: opts.embedder, lexicalThreshold, denseThreshold });
  return {
    generatedAt: opts.now.toISOString(),
    head: snapshot.head,
    duplicates: dup.pairs,
    conflicts: findConflicts(files, today),
    stale: findStale(files, opts.now, isCurrent),
    supersedeCandidates: findSupersedeCandidates(entries),
    stats: {
      today,
      files: files.length,
      currentLines: entries.length,
      candidatePairs: dup.candidates,
      embedder: opts.embedder?.model ?? null,
      lexicalThreshold,
      denseThreshold,
    },
  };
}
