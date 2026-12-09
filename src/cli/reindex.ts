// `mcp-commonplace reindex --dir <clone> [--cache <dir>] [--check]`
// Embeds every searchable line of a clone of the memory repo with the local model and fills the on-disk
// embedding cache. The default cache is the one the stdio server reads (defaultCacheDir()), so running this ahead
// of time means stdio starts with nothing to embed. The vector index itself is in memory (rebuilt in milliseconds
// from the cache); what is worth keeping between runs is the embeddings. The benchmark keeps its own cache in the
// repo's .cache and does not go through this command.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildCorpus } from "../core/retrieval/index.ts";
import type { Embedder } from "../core/types.ts";
import { snapshotFromDir } from "./brief.ts";
import { FileEmbeddingCache, InMemoryVectorIndex, LocalEmbedder, defaultCacheDir } from "../store/index/local.ts";
import { cacheKey, syncIndex } from "../store/index/sync.ts";
import { contentHash, embeddingText } from "../store/index/text.ts";

export interface ReindexIo {
  out: (text: string) => void;
  err: (text: string) => void;
  now: () => Date;
}

const USAGE =
  "usage: mcp-commonplace reindex --dir <clone-dir> [--cache <dir>] [--check]\n" +
  "  --cache  where the model and embeddings are kept; default $MCP_COMMONPLACE_CACHE, else ~/.cache/mcp-commonplace\n" +
  "  --check  only report whether every line is already embedded (exit 1 if not)\n";

function lines(n: number, what = "line"): string {
  return `${n} ${what}${n === 1 ? "" : "s"}`;
}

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
  const cacheDir = values.cache ?? defaultCacheDir();
  const started = io.now().getTime();

  const snapshot = await snapshotFromDir(values.dir);
  const docs = buildCorpus(snapshot, io.now());
  const embedder = overrides.embedder ?? new LocalEmbedder({ modelDir: join(cacheDir, "models") });
  const cache = await FileEmbeddingCache.open(cacheDir);
  const index = new InMemoryVectorIndex();

  const result = await syncIndex(docs, embedder, index, { cache, dryRun: values.check === true });

  if (values.check) {
    if (result.embedded > 0) {
      io.err(
        `${lines(result.embedded)} of ${docs.length} not embedded yet (cache: ${cacheDir}). Run "mcp-commonplace reindex --dir ${values.dir}${values.cache ? ` --cache ${values.cache}` : ""}" to embed them.\n`,
      );
      return 1;
    }
    io.out(`Index is complete: all ${lines(docs.length)} are already embedded (cache: ${cacheDir}).\n`);
    return 0;
  }

  // Keep the cache to text that still exists, then write it once.
  const keep = new Set<string>();
  for (const doc of docs) keep.add(cacheKey(embedder.model, await contentHash(embeddingText(doc))));
  const removed = cache.prune(keep);
  await cache.flush();
  const seconds = ((io.now().getTime() - started) / 1000).toFixed(1);
  if (result.embedded === 0 && removed === 0) {
    io.out(`Index is up to date: ${lines(docs.length)}, nothing new to embed (${seconds} s). Cache: ${cacheDir}\n`);
  } else {
    io.out(
      `Embedded ${lines(result.embedded, "new or changed line")}, reused ${result.reused}, removed ${removed} (${seconds} s). Cache: ${cacheDir}\n`,
    );
  }
  return 0;
}
