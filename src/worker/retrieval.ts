// Builds the optional hybrid-search dependencies for one Worker request from its bindings (DESIGN 7.4, 7.8).
//
// No AI or VECTORIZE binding: returns undefined and memory_search stays lexical (BM25), exactly the v1 cost.
// With both bindings:
// - embedder and reranker: Workers AI (bge-small-en-v1.5 with CLS pooling, bge-reranker-base).
// - index: Vectorize, with a per-path manifest of ids in OAUTH_KV under "idx:" (see src/store/index/workers-ai.ts).
//   The OAuth library uses other key prefixes, so the two never collide.
// - onWrite: after a write or delete, reindexes just that file. With an ExecutionContext the work runs in
//   ctx.waitUntil, so the write returns at once; failures are logged and never fail the write.
// - self-heal: a freshly deployed Worker has an empty index and nobody to run a command. The first search in an
//   isolate (and then at most once a minute) schedules a reconcile in waitUntil. It compares the current head with
//   "retrieval:head" in KV (the last head that was fully indexed). If they differ it reads one KV list (the
//   signature of every indexed path), picks the files whose signature differs plus indexed paths that no longer
//   exist, and indexes a bounded batch of them. Each request therefore does a bounded amount of work; later
//   searches continue where the last one stopped, and "retrieval:head" is written only when nothing is left.
//
// Workers limits: the free plan allows 50 subrequests per invocation. One reconcile uses about 3 for the snapshot
// and listing, then per file roughly 6 (KV get, AI embed per 100 texts, Vectorize upsert, KV put, KV put, Vectorize
// delete). RECONCILE_MAX_PATHS and RECONCILE_MAX_DOCS cap that, and embedding is batched 100 texts per AI call.
import { buildCorpus } from "../core/retrieval/index.ts";
import type { MemoryStore, RetrievalDeps, RetrievalDoc, VectorIndex } from "../core/types.ts";
import { KvPathManifest, VectorizeVectorIndex, WorkersAiEmbedder, WorkersAiReranker, idsSignature } from "../store/index/workers-ai.ts";
import type { AiLike, KvLike, VectorizeLike } from "../store/index/workers-ai.ts";
import { createOnWrite, desiredVectorIds, syncIndex } from "../store/index/sync.ts";

export const HEAD_KEY = "retrieval:head";
export const RECONCILE_MAX_PATHS = 5;
export const RECONCILE_MAX_DOCS = 200;
const RECONCILE_MIN_INTERVAL_MS = 60_000;

/** Isolate-wide state: one reconcile at a time, and not more than one start a minute. */
const state = { running: false, lastStart: 0 };

/** Test hook: forget the isolate state. */
export function resetReconcileState(): void {
  state.running = false;
  state.lastStart = 0;
}

function logFailure(what: string, e: unknown): void {
  console.error(`mcp-commonplace: ${what} failed: ${e instanceof Error ? e.message : String(e)}`);
}

function oneFileDocs(path: string, content: string, version: string): RetrievalDoc[] {
  return buildCorpus({ head: version, files: [{ path, content, version }] }, new Date());
}

export interface ReconcileResult {
  /** Index matches the snapshot head (or nothing was out of date). */
  complete: boolean;
  /** Files indexed or cleaned up in this call. */
  paths: number;
}

/** Brings a bounded number of out-of-date files into the index. Exported for tests. */
export async function reconcile(
  deps: { store: MemoryStore; embedder: WorkersAiEmbedder; index: VectorIndex; manifest: KvPathManifest; kv: KvLike },
  now: Date,
): Promise<ReconcileResult> {
  const snapshot = await deps.store.snapshot();
  if ((await deps.kv.get(HEAD_KEY)) === snapshot.head) return { complete: true, paths: 0 };

  const docs = buildCorpus(snapshot, now);
  const byPath = new Map<string, RetrievalDoc[]>();
  for (const d of docs) byPath.set(d.path, [...(byPath.get(d.path) ?? []), d]);
  const indexed = await deps.manifest.signatures();

  const outOfDate: string[] = [];
  for (const [path, pathDocs] of byPath) {
    if (indexed.get(path) !== (await idsSignature(await desiredVectorIds(pathDocs)))) outOfDate.push(path);
  }
  // Paths still indexed but gone from the repo (or with no searchable lines left).
  for (const path of indexed.keys()) if (!byPath.has(path)) outOfDate.push(path);

  const batch: string[] = [];
  let batchDocs = 0;
  for (const path of outOfDate) {
    const n = byPath.get(path)?.length ?? 0;
    if (batch.length >= RECONCILE_MAX_PATHS || (batch.length > 0 && batchDocs + n > RECONCILE_MAX_DOCS)) break;
    batch.push(path);
    batchDocs += n;
  }
  if (batch.length > 0) {
    await syncIndex(
      batch.flatMap((p) => byPath.get(p) ?? []),
      deps.embedder,
      deps.index,
      { knownPaths: batch },
    );
  }
  const complete = batch.length === outOfDate.length;
  if (complete) await deps.kv.put(HEAD_KEY, snapshot.head);
  return { complete, paths: batch.length };
}

export function retrievalDepsFromEnv(env: Env, store: MemoryStore, ctx?: Pick<ExecutionContext, "waitUntil">): RetrievalDeps | undefined {
  if (!env.AI || !env.VECTORIZE) return undefined;
  const ai = env.AI as unknown as AiLike;
  const kv = env.OAUTH_KV as unknown as KvLike;
  const embedder = new WorkersAiEmbedder(ai);
  const reranker = new WorkersAiReranker(ai);
  const manifest = new KvPathManifest(kv);
  const inner = new VectorizeVectorIndex(env.VECTORIZE as unknown as VectorizeLike, manifest);
  const sync = createOnWrite({ embedder, index: inner }, oneFileDocs);

  function scheduleReconcile(): void {
    if (!ctx || state.running || Date.now() - state.lastStart < RECONCILE_MIN_INTERVAL_MS) return;
    state.running = true;
    state.lastStart = Date.now();
    ctx.waitUntil(
      reconcile({ store, embedder, index: new VectorizeVectorIndex(env.VECTORIZE as unknown as VectorizeLike, manifest), manifest, kv }, new Date())
        .catch((e: unknown) => logFailure("index reconcile", e))
        .finally(() => {
          state.running = false;
        }),
    );
  }

  // Searching is the trigger for the self-heal, so an idle Worker does no indexing work.
  const index: VectorIndex = {
    upsert: (records) => inner.upsert(records),
    deleteByIds: (ids) => inner.deleteByIds(ids),
    idsForPath: (path) => inner.idsForPath(path),
    query: (vector, topK, filter) => {
      scheduleReconcile();
      return inner.query(vector, topK, filter);
    },
  };

  return {
    embedder,
    index,
    reranker,
    onWrite: async (change) => {
      const work = sync(change);
      if (!ctx) return work;
      ctx.waitUntil(work.catch((e: unknown) => logFailure("index update", e)));
    },
  };
}
