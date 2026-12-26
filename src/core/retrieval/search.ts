// The v2 search pipeline (DESIGN 7.4):
//   corpus -> prefix and temporal filter -> lexical and dense channels, for the query and any other phrasings
//   -> score fusion -> optional rerank -> ranking features -> similar lines name each other -> limit.
// Optional parts degrade to lexical search with a plain-English reason; they never throw.
import { entryKind, parseDocumentPath, parseFileMetaPath } from "../paths.ts";
import { isoDay } from "../temporal.ts";
import { LIMITS, type ChannelName, type RetrievalDoc, type RetrievalDeps, type RetrievalQuery, type ScoredDoc, type Snapshot } from "../types.ts";
import { Bm25Retriever, type Bm25Options } from "./bm25.ts";
import { buildCorpus, compareDocs, describedPassageText, passageText } from "./corpus.ts";
import { DENSE_FETCH_CAP, DenseRetriever } from "./dense.ts";
import { applyRankingFeatures, type RankingConfig } from "./features.ts";
import { filterCorpus, isVisibleAt } from "./filter.ts";
import { HYBRID_WEIGHTS, rrf, RRF_K, scoreFusion, type ChannelList, type ChannelWeights, type PhrasingLists } from "./fusion.ts";
import { findUpdates } from "./updates.ts";

export type SearchMode = "lexical" | "dense" | "hybrid";

/** Another line that says something similar: which of the two is newer is known, whether both are true is not. */
export interface SimilarLine {
  /** Whether `doc` is newer or older than the result that names it. */
  age: "newer" | "older";
  doc: ScoredDoc["doc"];
}

/** A result, with the other lines a reader should see before relying on it. */
export interface SearchHit extends ScoredDoc {
  /** Older current lines with the same topic key in the same file, best first. Each is shown here instead of as a result of its own. */
  olderSameKey?: ScoredDoc[];
  /** Lines that this one may replace or be replaced by, or may be true beside: for the reader to judge. Newest first, at most MAX_COMPARE. */
  compareWith?: SimilarLine[];
}

export interface SearchOutcome {
  results: SearchHit[];
  /** The mode that actually ran: "lexical" after any fallback. */
  mode: SearchMode;
  /** Channels that produced the results, in pipeline order. */
  channels: ChannelName[];
  /** Why the search ran with less than was asked for, in plain English. Absent when nothing degraded. */
  degraded?: string;
}

export interface SearchMemoryOptions {
  mode?: SearchMode;
  /** Other phrasings of the same question, from the calling agent. At most MAX_ALSO are used; blanks and repeats are dropped. */
  also?: string[];
  /** How channels are merged: "score" (default) or v2's "rrf", which ignores `also`. */
  fusion?: "score" | "rrf";
  /** Fold older lines with the same key in the same file, and make similar lines name each other (default true). */
  relateLines?: boolean;
  /** Treat a project's folder name as a name of the files in it (default true). */
  projectNames?: boolean;
  /** Share of the reranker's opinion in the order of the reranked head, 0 to 1 (default RERANK_SHARE). */
  rerankShare?: number;
  /** RRF constant k (default RRF_K). */
  rrfK?: number;
  /** Channel weights for weighted RRF (default HYBRID_WEIGHTS). */
  weights?: ChannelWeights;
  /** How many fused results the reranker rescores (default 20). 0 skips rerank. */
  rerankTopN?: number;
  /** Candidates per channel (default 50, raised to the query limit when that is larger). */
  candidateK?: number;
  /** Tuning hooks for the benchmark's dev split; production uses the defaults. */
  ranking?: RankingConfig;
  bm25?: Omit<Bm25Options, "minRelativeScore">;
  /**
   * Most results from any one saved document or stored file (default: no cap). memory_search sets it so one long
   * transcript, which is hundreds of passages on the same topic, cannot push every memory fact out of the results.
   * Memory files are never capped.
   */
  maxPerEntry?: number;
}

/** The document or stored file a doc belongs to, for maxPerEntry; undefined for memory files. */
function entryOf(path: string): string | undefined {
  return parseDocumentPath(path)?.dir ?? parseFileMetaPath(path)?.path;
}

/** Drops items past `cap` per document or file, keeping order. Memory files are never capped. */
export function capItems<T extends { doc: RetrievalDoc }>(items: T[], cap: number): T[] {
  const seen = new Map<string, number>();
  return items.filter((r) => {
    const entry = entryOf(r.doc.path);
    if (entry === undefined) return true;
    const n = (seen.get(entry) ?? 0) + 1;
    seen.set(entry, n);
    return n <= cap;
  });
}

export const DEFAULT_CANDIDATE_K = 50;
/** Other phrasings used per search. Each costs one more vector index query; they share one embedding call. */
export const MAX_ALSO = 4;
/**
 * The reranked head is ordered by half the reranker's score and half the fused score, each scaled to 0..1. On the dev
 * split any share from 0.4 to 0.8 beat the reranker's order alone, which v2 used (docs/retrieval-v3.md).
 */
export const RERANK_SHARE = 0.5;
/** Similar lines named per result. A newest line can stand above a long row of older ones. */
export const MAX_COMPARE = 5;
/** How far down the ranking the check for similar lines looks. Lines further down are not compared, to bound its CPU. */
export const RELATE_POOL = 60;

/** The v2 pipeline, for the benchmark's v2 rows. The embedded text also changed: see embeddingTextV2. */
export const V2_PIPELINE: Readonly<Pick<SearchMemoryOptions, "fusion" | "rerankShare" | "relateLines" | "projectNames">> = Object.freeze({
  fusion: "rrf",
  rerankShare: 1,
  relateLines: false,
  projectNames: false,
});
/**
 * How many fused results the reranker rescores. Measured on the benchmark's dev split (36 queries, one query is
 * 0.028) with the int8-quantised local copy of bge-reranker-base: top 20 gave recall@5 0.639 against hybrid's
 * 0.583 but MRR 0.494 against 0.538 (nDCG@10 0.567 against 0.570), and top 30 was no better (0.625, 0.490,
 * 0.562). On dev that is within noise, so nothing here turns rerank on (deps.reranker does); the README
 * reports the test split.
 */
export const DEFAULT_RERANK_TOP_N = 20;

const NO_DENSE = "needs an embedder and a vector index, and none is configured here, so these are lexical (BM25) results.";
const DENSE_FAILED = "Semantic search failed (the embedder or the vector index returned an error), so these are lexical (BM25) results.";
const RERANK_FAILED = "The reranker failed, so results keep their fused order.";

/**
 * Ranked memory search over one snapshot. Default mode: hybrid when deps has both an embedder and a
 * vector index, else lexical. Asking for hybrid or dense without them gives lexical results and a
 * `degraded` reason, as does a dense channel or reranker that throws at run time.
 *
 * query.limit is clamped to 1..LIMITS.maxSearchResults (a non-finite limit means the default).
 * Only an invalid query.asOf throws (INVALID_FORMAT, from filterCorpus).
 */
export async function searchMemory(
  snapshot: Snapshot,
  query: RetrievalQuery,
  deps: RetrievalDeps | undefined,
  opts: SearchMemoryOptions = {},
): Promise<SearchOutcome> {
  const reasons: string[] = [];
  const embedder = deps?.embedder;
  const vectorIndex = deps?.index;
  let mode: SearchMode = opts.mode ?? (embedder && vectorIndex ? "hybrid" : "lexical");
  if (mode !== "lexical" && !(embedder && vectorIndex)) {
    reasons.push(`${mode === "dense" ? "Dense" : "Hybrid"} search ${NO_DENSE}`);
    mode = "lexical";
  }

  const corpus = filterCorpus(buildCorpus(snapshot, query.now), query);
  const limit = clampLimit(query.limit);
  const cap = opts.maxPerEntry !== undefined && opts.maxPerEntry > 0 ? opts.maxPerEntry : undefined;
  const done = (results: SearchHit[], channels: ChannelName[]): SearchOutcome => ({
    results,
    mode,
    channels,
    ...(reasons.length > 0 ? { degraded: reasons.join(" ") } : {}),
  });
  if (query.text.trim().length === 0 || corpus.length === 0) return done([], []);

  const candidateK = Math.max(opts.candidateK ?? DEFAULT_CANDIDATE_K, limit);
  const useScores = opts.fusion !== "rrf";
  const phrasings = useScores ? [query.text, ...otherPhrasings(query.text, opts.also)] : [query.text];
  // With a per-entry cap, each channel's candidates are capped too, before they are cut to candidateK: otherwise
  // one long transcript fills every candidate slot and a fact never reaches fusion. The lexical channel scores
  // the whole corpus anyway, so it is asked for every match; dense is bounded by its own fetch cap.
  const capped = (items: ChannelList["items"]): ChannelList["items"] => (cap === undefined ? items : capItems(items, cap).slice(0, candidateK));
  const fetchK = cap === undefined ? candidateK : corpus.length;
  let denseLists: ChannelList["items"][] | undefined;

  if (mode !== "lexical" && embedder && vectorIndex) {
    try {
      const dense = new DenseRetriever(embedder, vectorIndex, query.prefix ? { pathPrefix: query.prefix } : {});
      denseLists = (await dense.retrieveAll(phrasings, corpus, Math.min(fetchK, DENSE_FETCH_CAP))).map(capped);
    } catch {
      reasons.push(DENSE_FAILED);
      mode = "lexical";
    }
  }
  // Weak-match pruning only when lexical is the only channel: in hybrid, fusion sees every lexical candidate, since
  // a partial word match plus a strong semantic match is a good result.
  const lexical = mode === "dense" ? undefined : new Bm25Retriever({ projectNames: opts.projectNames !== false, ...opts.bm25, minRelativeScore: denseLists ? 0 : undefined });
  const lists: PhrasingLists[] = phrasings.map((text, i) => {
    const found = lexical?.searchScored(text, corpus, fetchK);
    return {
      ...(found ? { lexical: { ...found, items: capped(found.items) } } : {}),
      ...(denseLists ? { dense: denseLists[i] ?? [] } : {}),
    };
  });
  const channels: ChannelName[] = [...(lexical ? (["lexical"] as const) : []), ...(denseLists ? (["dense"] as const) : [])];

  // One list needs no fusion: rrf keeps its order and v2's scores.
  const one = lists[0]!;
  let results =
    useScores && (lists.length > 1 || channels.length > 1)
      ? scoreFusion(lists)
      : rrf(
          [...(one.lexical ? [{ name: "lexical" as const, items: one.lexical.items }] : []), ...(one.dense ? [{ name: "dense" as const, items: one.dense }] : [])],
          opts.rrfK ?? RRF_K,
          opts.weights ?? HYBRID_WEIGHTS,
        );

  const topN = opts.rerankTopN ?? DEFAULT_RERANK_TOP_N;
  if (deps?.reranker && topN > 0 && results.length > 0) {
    try {
      results = await rerank(deps.reranker, query.text, results, topN, opts.rerankShare ?? RERANK_SHARE);
      channels.push("rerank");
    } catch {
      reasons.push(RERANK_FAILED);
    }
  }

  results = applyRankingFeatures(results, { now: query.now, ...(query.asOf ? { asOf: query.asOf } : {}), ...(opts.ranking ? { ranking: opts.ranking } : {}) });
  if (cap !== undefined) results = capItems(results, cap);
  const hits = opts.relateLines === false ? results : relateLines(results, query.asOf ?? isoDay(query.now));
  return done(hits.slice(0, limit), channels);
}

function otherPhrasings(text: string, also: string[] | undefined): string[] {
  const seen = new Set([text.trim().toLowerCase()]);
  const out: string[] = [];
  for (const raw of also ?? []) {
    const p = raw.trim();
    if (p.length === 0 || seen.has(p.toLowerCase())) continue;
    seen.add(p.toLowerCase());
    out.push(p);
    if (out.length === MAX_ALSO) break;
  }
  return out;
}

/**
 * Adds to each result the similar lines it should be compared with. Every line keeps its place, except an older line
 * with the same key in the same file: that one goes under the newest, which takes the better of their two places. Only
 * lines live on `asOf` are compared, so history asked for with includeHistory is left alone (it is already marked).
 */
function relateLines(results: ScoredDoc[], asOf: string): SearchHit[] {
  // A passage of a transcript is what somebody said, not a fact that another line could replace.
  const pool = results.filter((r) => entryKind(r.doc.path) === "memory").slice(0, RELATE_POOL);
  const { sameKey, newer, older } = findUpdates(pool.map((r) => r.doc).filter((d) => isVisibleAt(d, asOf)));
  if (sameKey.size === 0 && newer.size === 0) return results;
  const byId = new Map(pool.map((r) => [r.doc.id, r]));
  const placed = new Map<string, SearchHit>();
  const out: SearchHit[] = [];
  for (const r of results) {
    const head = sameKey.get(r.doc.id);
    const id = head?.id ?? r.doc.id;
    let hit = placed.get(id);
    if (!hit) {
      hit = { ...(head ? byId.get(id)! : r), score: r.score };
      const next = newer.get(id);
      const similar: SimilarLine[] = [...(next ? [{ age: "newer" as const, doc: next }] : []), ...(older.get(id) ?? []).map((doc) => ({ age: "older" as const, doc }))];
      if (similar.length > 0) hit.compareWith = similar.slice(0, MAX_COMPARE);
      placed.set(id, hit);
      out.push(hit);
    }
    if (head) (hit.olderSameKey ??= []).push(r);
  }
  return out;
}

function clampLimit(limit: number): number {
  const n = Number.isFinite(limit) ? Math.floor(limit) : LIMITS.defaultSearchResults;
  return Math.max(1, Math.min(n, LIMITS.maxSearchResults));
}

/**
 * Rescores the first `topN` fused results with the cross-encoder and orders them by
 * share * rerank score + (1 - share) * fused score, both scaled to 0..1 within the head (0.5 when all are equal;
 * the fused score breaks ties). Their score becomes 1 + that, which keeps every reranked result above the untouched tail (fused
 * scores are at most 1) and gives the ranking features a positive, relative scale to act on.
 * Throws when the reranker fails or returns the wrong number of finite scores.
 */
async function rerank(
  reranker: NonNullable<RetrievalDeps["reranker"]>,
  query: string,
  fused: ScoredDoc[],
  topN: number,
  share: number,
): Promise<ScoredDoc[]> {
  const head = fused.slice(0, topN);
  const scores = await reranker.rerank(query, head.map((r) => (share === 1 ? passageText : describedPassageText)(r.doc)));
  if (!Array.isArray(scores) || scores.length !== head.length || !scores.every((s) => Number.isFinite(s))) {
    throw new Error("The reranker returned the wrong number of scores.");
  }
  const scaled = toUnit(scores);
  const fusedScaled = toUnit(head.map((r) => r.fused ?? r.score));
  const byRerank = scores.map((_, i) => i).sort((a, b) => scores[b]! - scores[a]! || a - b);
  const rerankRank = new Map(byRerank.map((i, rank) => [i, rank + 1]));
  const reranked = head
    .map((r, i) => ({
      ...r,
      channels: { ...r.channels, rerank: { rank: rerankRank.get(i)!, score: scores[i]! } },
      score: 1 + share * scaled[i]! + (1 - share) * fusedScaled[i]!,
    }))
    .sort((a, b) => b.score - a.score || (b.fused ?? 0) - (a.fused ?? 0) || compareDocs(a.doc, b.doc));
  return [...reranked, ...fused.slice(topN)];
}

/** Scales to 0..1 by the smallest and largest value; 0.5 for all when they are equal. */
function toUnit(xs: number[]): number[] {
  const min = Math.min(...xs);
  const span = Math.max(...xs) - min;
  return xs.map((x) => (span > 0 ? (x - min) / span : 0.5));
}
