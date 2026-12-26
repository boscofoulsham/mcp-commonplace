// The v2 search pipeline (DESIGN 7.4):
//   corpus -> prefix and temporal filter -> lexical and dense channels -> RRF -> optional rerank
//   -> ranking features -> limit.
// Optional parts degrade to lexical search with a plain-English reason; they never throw.
import { parseDocumentPath, parseFileMetaPath } from "../paths.ts";
import { LIMITS, type ChannelName, type RetrievalDoc, type RetrievalDeps, type RetrievalQuery, type ScoredDoc, type Snapshot } from "../types.ts";
import { Bm25Retriever, type Bm25Options } from "./bm25.ts";
import { buildCorpus, compareDocs, passageText } from "./corpus.ts";
import { DENSE_FETCH_CAP, DenseRetriever } from "./dense.ts";
import { applyRankingFeatures, type RankingConfig } from "./features.ts";
import { filterCorpus } from "./filter.ts";
import { HYBRID_WEIGHTS, rrf, RRF_K, type ChannelList, type ChannelWeights } from "./fusion.ts";

export type SearchMode = "lexical" | "dense" | "hybrid";

export interface SearchOutcome {
  results: ScoredDoc[];
  /** The mode that actually ran: "lexical" after any fallback. */
  mode: SearchMode;
  /** Channels that produced the results, in pipeline order. */
  channels: ChannelName[];
  /** Why the search ran with less than was asked for, in plain English. Absent when nothing degraded. */
  degraded?: string;
}

export interface SearchMemoryOptions {
  mode?: SearchMode;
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
  const cap = opts.maxPerEntry;
  const done = (results: ScoredDoc[], channels: ChannelName[]): SearchOutcome => ({
    results: (cap !== undefined && cap > 0 ? capItems(results, cap) : results).slice(0, limit),
    mode,
    channels,
    ...(reasons.length > 0 ? { degraded: reasons.join(" ") } : {}),
  });
  if (query.text.trim().length === 0 || corpus.length === 0) return done([], []);

  const candidateK = Math.max(opts.candidateK ?? DEFAULT_CANDIDATE_K, limit);
  // With a per-entry cap, each channel's candidates are capped too, before they are cut to candidateK: otherwise
  // one long transcript fills every candidate slot and a fact never reaches fusion. The lexical channel scores
  // the whole corpus anyway, so it is asked for every match; dense is bounded by its own fetch cap.
  const capped = (items: { doc: RetrievalDoc; score: number }[]): { doc: RetrievalDoc; score: number }[] =>
    cap !== undefined && cap > 0 ? capItems(items, cap).slice(0, candidateK) : items;
  const fetchK = cap !== undefined && cap > 0 ? corpus.length : candidateK;
  const lists: ChannelList[] = [];

  if (mode !== "lexical" && embedder && vectorIndex) {
    try {
      const dense = new DenseRetriever(embedder, vectorIndex, query.prefix ? { pathPrefix: query.prefix } : {});
      lists.push({ name: "dense", items: capped(await dense.retrieve(query.text, corpus, Math.min(fetchK, DENSE_FETCH_CAP))) });
    } catch {
      reasons.push(DENSE_FAILED);
      mode = "lexical";
    }
  }
  if (mode !== "dense") {
    // Weak-match pruning only when lexical is the only channel: in hybrid, fusion sees every lexical
    // candidate, since a partial word match plus a strong semantic match is a good result.
    // Checked on the dev split (36 queries) because hybrid loses some of dense's paraphrase hits: the
    // results that push them out are almost all in both channels' lists (28 of 30 across the three lost
    // dev queries), and RRF with k = 60 rates two middling ranks above one first place. Most of them are
    // real lexical matches on a topic word, not the weak tail, so pruning before fusion changed little:
    // BM25's own 0.3 floor left recall@5 at 0.583 (MRR 0.538 to 0.546, nDCG@10 0.570 to 0.583, under one
    // query's worth) and a 0.5 floor lost a query (recall@5 0.556). Within noise, so no change.
    const lexical = new Bm25Retriever({ ...opts.bm25, minRelativeScore: lists.length === 0 ? undefined : 0 });
    lists.unshift({ name: "lexical", items: capped(lexical.search(query.text, corpus, fetchK)) });
  }

  let results = rrf(lists, opts.rrfK ?? RRF_K, opts.weights ?? HYBRID_WEIGHTS);
  const channels: ChannelName[] = lists.map((l) => l.name);

  const topN = opts.rerankTopN ?? DEFAULT_RERANK_TOP_N;
  if (deps?.reranker && topN > 0 && results.length > 0) {
    try {
      results = await rerank(deps.reranker, query.text, results, topN);
      channels.push("rerank");
    } catch {
      reasons.push(RERANK_FAILED);
    }
  }

  results = applyRankingFeatures(results, { now: query.now, ...(query.asOf ? { asOf: query.asOf } : {}), ...(opts.ranking ? { ranking: opts.ranking } : {}) });
  return done(results, channels);
}

function clampLimit(limit: number): number {
  const n = Number.isFinite(limit) ? Math.floor(limit) : LIMITS.defaultSearchResults;
  return Math.max(1, Math.min(n, LIMITS.maxSearchResults));
}

/**
 * Rescores the first `topN` fused results with the cross-encoder and puts them in rerank order
 * (fused score breaks ties). Their score becomes 1 + the rerank score scaled to 0..1 within the
 * head (0.5 when all are equal), which keeps every reranked result above the untouched tail (fused
 * RRF scores are far below 1) and gives the ranking features a positive, relative scale to act on.
 * Throws when the reranker fails or returns the wrong number of finite scores.
 */
async function rerank(
  reranker: NonNullable<RetrievalDeps["reranker"]>,
  query: string,
  fused: ScoredDoc[],
  topN: number,
): Promise<ScoredDoc[]> {
  const head = fused.slice(0, topN);
  const scores = await reranker.rerank(query, head.map((r) => passageText(r.doc)));
  if (!Array.isArray(scores) || scores.length !== head.length || !scores.every((s) => Number.isFinite(s))) {
    throw new Error("The reranker returned the wrong number of scores.");
  }
  const min = Math.min(...scores);
  const span = Math.max(...scores) - min;
  const ordered = head
    .map((r, i) => ({ r, s: scores[i]! }))
    .sort((a, b) => b.s - a.s || (b.r.fused ?? 0) - (a.r.fused ?? 0) || compareDocs(a.r.doc, b.r.doc));
  const reranked = ordered.map(({ r, s }, i) => ({
    ...r,
    channels: { ...r.channels, rerank: { rank: i + 1, score: s } },
    score: 1 + (span > 0 ? (s - min) / span : 0.5),
  }));
  return [...reranked, ...fused.slice(topN)];
}
