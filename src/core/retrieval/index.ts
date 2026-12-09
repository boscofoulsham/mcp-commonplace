// v2 retrieval engine (DESIGN 7.4). Runtime-agnostic: runs in the Worker and in Node.
export { buildCorpus, compareDocs, FILE_LINE_ID, passageText } from "./corpus.ts";
export { filterCorpus, isVisibleAt, type CorpusFilter } from "./filter.ts";
export {
  Bm25Retriever,
  BM25_DEFAULTS,
  BM25_FIELD_WEIGHTS,
  KEEP_TOP,
  PHRASE_BOOST,
  phraseOf,
  pruneWeak,
  type Bm25Field,
  type Bm25Options,
} from "./bm25.ts";
export { DenseRetriever, DENSE_FETCH_CAP, DENSE_OVERFETCH } from "./dense.ts";
export { HYBRID_WEIGHTS, rrf, RRF_K, type ChannelList, type ChannelWeights } from "./fusion.ts";
export { applyRankingFeatures, featureMultiplier, RANKING, type RankingConfig } from "./features.ts";
export {
  DEFAULT_CANDIDATE_K,
  DEFAULT_RERANK_TOP_N,
  explain,
  searchMemory,
  type SearchMemoryOptions,
  type SearchMode,
  type SearchOutcome,
} from "./search.ts";
export { mrr, ndcgAtK, recallAtK } from "./metrics.ts";
