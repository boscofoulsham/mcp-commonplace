// Local stdio mode: the same tools as the remote server, backed by the same GitHub repo.
import { homedir } from "node:os";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { buildCorpus } from "../core/retrieval/index.ts";
import { buildServer } from "../mcp/register.ts";
import { GitHubStore } from "../store/github.ts";
import { FileEmbeddingCache, InMemoryVectorIndex, LocalEmbedder } from "../store/index/local.ts";
import { createOnWrite, syncIndex } from "../store/index/sync.ts";
import type { Embedder, MemoryStore, RetrievalDoc, ToolContext } from "../core/types.ts";

export interface StdioOptions {
  token: string;
  /** "owner/name" */
  repo: string;
  branch?: string;
  client?: string;
  version?: string;
  /** Skip the local embedding model: search stays lexical (BM25). */
  lexical?: boolean;
  /** Where the model and embedding cache live. Default: $MCP_COMMONPLACE_CACHE or ~/.cache/mcp-commonplace. */
  cacheDir?: string;
}

function defaultCacheDir(): string {
  return process.env.MCP_COMMONPLACE_CACHE ?? join(homedir(), ".cache", "mcp-commonplace");
}

function oneFileDocs(path: string, content: string, version: string): RetrievalDoc[] {
  return buildCorpus({ head: version, files: [{ path, content, version }] }, new Date());
}

/**
 * Builds the local vector index in the background and attaches it to `ctx.retrieval` when it is ready. Until then
 * (and for good if the model cannot load) searches are lexical. Never throws and never writes to stdout; a failure
 * logs one line through `log`. Resolves when the attempt has finished.
 */
export async function attachLocalRetrieval(
  ctx: ToolContext,
  store: MemoryStore,
  opts: { cacheDir: string; embedder?: Embedder; log: (line: string) => void },
): Promise<void> {
  const embedder = opts.embedder ?? new LocalEmbedder({ modelDir: join(opts.cacheDir, "models") });
  const index = new InMemoryVectorIndex();
  try {
    const cache = await FileEmbeddingCache.open(opts.cacheDir);
    // Writes made while the first build runs are indexed as they happen; they are idempotent with the build.
    ctx.retrieval = { onWrite: createOnWrite({ embedder, index, cache }, oneFileDocs) };
    await embedder.embed(["warm up"], "passage"); // loads the model; fails here, not mid-build, if it cannot
    const snapshot = await store.snapshot();
    await syncIndex(buildCorpus(snapshot, new Date()), embedder, index, { cache });
    await cache.flush();
    const onWrite = createOnWrite({ embedder, index, cache }, oneFileDocs);
    ctx.retrieval = {
      embedder,
      index,
      onWrite: async (change) => {
        await onWrite(change);
        await cache.flush();
      },
    };
  } catch (e) {
    ctx.retrieval = undefined;
    opts.log(`mcp-commonplace: hybrid search unavailable, using lexical search (${e instanceof Error ? e.message : String(e)})\n`);
  }
}

export async function runStdio(opts: StdioOptions): Promise<void> {
  const [owner, repo, ...rest] = opts.repo.split("/");
  if (!owner || !repo || rest.length > 0) throw new Error(`--repo must look like owner/name, got "${opts.repo}"`);
  const store = new GitHubStore({ owner, repo, branch: opts.branch, token: opts.token });
  const ctx: ToolContext = {
    store,
    actor: { client: opts.client ?? "claude-code-local", user: "local" },
    now: () => new Date(),
  };
  const server = buildServer(() => ctx, { version: opts.version ?? "0.0.0" });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout belongs to the protocol; log to stderr only.
  process.stderr.write(`mcp-commonplace: stdio server ready for ${owner}/${repo}\n`);
  if (!opts.lexical) {
    // Not awaited: the server answers (lexically) while the index builds.
    void attachLocalRetrieval(ctx, store, {
      cacheDir: opts.cacheDir ?? defaultCacheDir(),
      log: (line) => void process.stderr.write(line),
    });
  }
}
