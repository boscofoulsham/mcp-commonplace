// `mcp-commonplace reindex --dir <clone> [--cache .cache] [--check]`
// Embeds every searchable line of a clone of the memory repo with the local model and fills the on-disk
// embedding cache, so the benchmark and CI never re-embed unchanged text. The vector index itself is in memory
// (rebuilt in milliseconds from the cache); what is worth keeping between runs is the embeddings.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildCorpus } from "../core/retrieval/index.ts";
import type { Embedder } from "../core/types.ts";
import { snapshotFromDir } from "./brief.ts";
import { FileEmbeddingCache, InMemoryVectorIndex, LocalEmbedder } from "../store/index/local.ts";
import { cacheKey, syncIndex } from "../store/index/sync.ts";
import { contentHash, embeddingText } from "../store/index/text.ts";

export interface ReindexIo {
  out: (text: string) => void;
  err: (text: string) => void;
  now: () => Date;
}

const USAGE = "usage: mcp-commonplace reindex --dir <clone-dir> [--cache <dir>, default .cache] [--check]\n";

/** `overrides.embedder` lets tests run without the real model. */
export async function runReindex(args: string[], io: ReindexIo, overrides: { embedder?: Embedder } = {}): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: { dir: { type: "string" }, cache: { type: "string" }, check: { type: "boolean" } },
      allowPositionals: false,
      strict: true,
    }));
  } catch (e) {
    io.err(`error: ${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  if (!values.dir) {
    io.err(`error: reindex needs --dir <clone-dir>\n${USAGE}`);
    return 2;
  }
  const cacheDir = values.cache ?? ".cache";
  const started = io.now().getTime();

  const snapshot = await snapshotFromDir(values.dir);
  const docs = buildCorpus(snapshot, io.now());
  const embedder = overrides.embedder ?? new LocalEmbedder({ modelDir: join(cacheDir, "models") });
  const cache = await FileEmbeddingCache.open(cacheDir);
  const index = new InMemoryVectorIndex();

  const result = await syncIndex(docs, embedder, index, { cache, dryRun: values.check === true });
  const seconds = ((io.now().getTime() - started) / 1000).toFixed(1);
  const summary = `docs ${docs.length}, embedded ${result.embedded}, reused ${result.reused}, deleted ${result.deleted}, ${seconds}s\n`;

  if (values.check) {
    if (result.embedded > 0) {
      io.err(`reindex --check: ${result.embedded} of ${docs.length} docs are not in the embedding cache. Run "mcp-commonplace reindex --dir ${values.dir}" to fill it.\n`);
      io.out(summary);
      return 1;
    }
    io.out(`reindex --check: cache is complete. ${summary}`);
    return 0;
  }

  // Keep the cache to text that still exists, then write it once.
  const keep = new Set<string>();
  for (const doc of docs) keep.add(cacheKey(embedder.model, await contentHash(embeddingText(doc))));
  cache.prune(keep);
  await cache.flush();
  io.out(`reindexed ${values.dir}: ${summary}`);
  return 0;
}
