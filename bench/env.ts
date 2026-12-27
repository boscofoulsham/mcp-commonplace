// Shared set-up for run.ts and retrieve.ts: the fixed clock, the bench root, the embedded corpus and the reranker.
// Embeddings are cached on disk by content hash (.cache/embeddings), so only the first run on a
// new corpus pays for the model; the cache is rebuildable and never committed.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FileEmbeddingCache, InMemoryVectorIndex, LocalEmbedder, DEFAULT_CACHE_DIR } from "../src/store/index/local.ts";
import { LocalReranker } from "../src/store/index/local-rerank.ts";
import { syncIndex } from "../src/store/index/sync.ts";
import { embeddingTextV2 } from "../src/store/index/text.ts";
import type { RetrievalDeps, RetrievalDoc } from "../src/core/types.ts";

/** Fixed clock for every query and for the temporal filter, so a run does not depend on today's date. */
export const BENCH_NOW = new Date("2026-12-01T12:00:00Z");
export const BENCH_ROOT = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(BENCH_ROOT, "..");

export interface Embedded {
  deps: RetrievalDeps;
  model: string;
  embedded: number;
  reused: number;
}

/**
 * Embeds the docs with the local model (through the file cache) and returns the retrieval deps. `text` picks what is
 * embedded: "v3" is what the product embeds now, "v2" what the v2 systems are measured with.
 */
export async function embedCorpus(docs: RetrievalDoc[], cacheDir: string = DEFAULT_CACHE_DIR, text: "v2" | "v3" = "v3"): Promise<Embedded> {
  const embedder = new LocalEmbedder({ modelDir: join(cacheDir, "models") });
  const index = new InMemoryVectorIndex();
  const cache = await FileEmbeddingCache.open(cacheDir);
  const result = await syncIndex(docs, embedder, index, { cache, ...(text === "v2" ? { textOf: embeddingTextV2 } : {}) });
  await cache.flush();
  return { deps: { embedder, index, timeoutMs: 0 }, model: embedder.model, embedded: result.embedded, reused: result.reused };
}

/**
 * Loads the local cross-encoder for hybrid+rerank (downloaded into the same models folder on first use). Never
 * throws: a reranker that cannot load comes back as the reason, so the system is reported unavailable, not faked.
 */
export async function loadReranker(cacheDir: string = DEFAULT_CACHE_DIR): Promise<{ reranker: LocalReranker } | { unavailable: string }> {
  const reranker = new LocalReranker({ modelDir: join(cacheDir, "models") });
  try {
    await reranker.ready();
    return { reranker };
  } catch (e) {
    return { unavailable: `the local reranker (${reranker.model}) could not load: ${e instanceof Error ? e.message : String(e)}` };
  }
}
