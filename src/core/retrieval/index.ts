// v2 retrieval engine (DESIGN 7.4). Runtime-agnostic: runs in the Worker and in Node.
export { buildCorpus, compareDocs, contextOf, describedPassageText, FILE_LINE_ID, fileCorpus, passageText, placeOf } from "./corpus.ts";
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
export { ALSO_WEIGHT, DENSE_SHARE, HYBRID_WEIGHTS, rrf, RRF_K, scoreFusion, type ChannelList, type ChannelWeights, type PhrasingLists } from "./fusion.ts";
export { applyRankingFeatures, featureMultiplier, RANKING, type RankingConfig } from "./features.ts";
export {
  DEFAULT_CANDIDATE_K,
  DEFAULT_RERANK_TOP_N,
  MAX_ALSO,
  MAX_COMPARE,
  RELATE_POOL,
  RERANK_SHARE,
  searchMemory,
  V2_PIPELINE,
  type SearchHit,
  type SearchMemoryOptions,
  type SearchMode,
  type SearchOutcome,
  type SimilarLine,
} from "./search.ts";
export { compareAge, findUpdates, gradeUpdate, isDotted, type FoundUpdates, type UpdateGrade, type UpdateLine } from "./updates.ts";
export { MODEL_TIMEOUT_MS } from "./timeout.ts";
export { mrr, ndcgAtK, recallAtK } from "./metrics.ts";
