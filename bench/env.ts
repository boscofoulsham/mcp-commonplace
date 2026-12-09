// Shared set-up for run.ts and retrieve.ts: the fixed clock, the bench root and the embedded corpus.
// Embeddings are cached on disk by content hash (.cache/embeddings), so only the first run on a
// new corpus pays for the model; the cache is rebuildable and never committed.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FileEmbeddingCache, InMemoryVectorIndex, LocalEmbedder, DEFAULT_CACHE_DIR } from "../src/store/index/local.ts";
import { syncIndex } from "../src/store/index/sync.ts";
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

/** Embeds the docs with the local model (through the file cache) and returns the retrieval deps. */
export async function embedCorpus(docs: RetrievalDoc[], cacheDir: string = DEFAULT_CACHE_DIR): Promise<Embedded> {
  const embedder = new LocalEmbedder({ modelDir: join(cacheDir, "models") });
  const index = new InMemoryVectorIndex();
  const cache = await FileEmbeddingCache.open(cacheDir);
  const result = await syncIndex(docs, embedder, index, { cache });
  await cache.flush();
  return { deps: { embedder, index }, model: embedder.model, embedded: result.embedded, reused: result.reused };
}
