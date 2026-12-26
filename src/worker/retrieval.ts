// Builds the optional hybrid-search dependencies for one Worker request from its bindings (DESIGN 7.4, 7.8).
//
// Hybrid search needs three bindings: AI, VECTORIZE and INDEX_KV. With any of them missing this returns undefined
// and memory_search stays lexical (BM25), with no calls beyond GitHub.
// With all three:
// - embedder: Workers AI bge-small-en-v1.5 with CLS pooling.
// - reranker: only when the var RERANK is "on". Off by default: on the benchmark's dev split, where the decision was
//   made, it was within noise (the live check measured the Workers AI reranker on the test split only).
// - index: Vectorize, with a per-path manifest of ids under "idx:" in INDEX_KV (see src/store/index/workers-ai.ts).
//   INDEX_KV is a namespace of its own so indexing cannot use up the 1,000 free daily KV writes OAUTH_KV needs
//   for sign-ins.
// - onWrite: after a write or delete, reindexes just that file, at most ON_WRITE_MAX_DOCS new lines (a whole new
//   large file is finished by the self-heal). With an ExecutionContext the work runs in ctx.waitUntil, so the write
//   returns at once; failures are logged and never fail the write.
// - self-heal: a freshly deployed Worker has an empty index and nobody to run a command. The first search in an
//   isolate (and then at most once a minute) schedules a reconcile in waitUntil. It compares the current head with
//   "retrieval:head" in KV (the last head that was fully indexed). If they differ it lists the signature of every
//   indexed path, picks the files whose signature differs plus indexed paths that no longer exist, and indexes as
//   many of them as fit its budget. Later searches continue where the last one stopped, and "retrieval:head" is
//   written only when nothing is left.
//
// Workers limits: the free plan allows 50 subrequests and 1,000 calls to Cloudflare's own services per invocation.
// Cloudflare's page does not say which of the two Workers AI and Vectorize calls count against, so the reconcile
// counts every binding call it makes against RECONCILE_SUBREQUEST_BUDGET (40), which stays under 50 either way,
// leaving room for the search that scheduled it. Before each
// file it checks the worst case for that file (pathSyncCost) still fits, and embeds at most RECONCILE_MAX_DOCS new
// lines per pass; a file with more is split across passes. Embedding is batched 100 texts per AI call (the model's
// documented maximum). A file that fails is recorded under "idx-failed:<path>" with a count and the head; after
// MAX_ATTEMPTS failures at one head it is skipped, so the files after it still get indexed, and it is tried again
// once the repo changes.
import { buildCorpus } from "../core/retrieval/index.ts";
import type { MemoryStore, RetrievalDeps, RetrievalDoc, VectorIndex } from "../core/types.ts";
import { unreadAt } from "../core/unread.ts";
import {
  KvPathManifest,
  VectorizeVectorIndex,
  WORKERS_AI_EMBED_BATCH,
  WorkersAiEmbedder,
  WorkersAiReranker,
  idsSignature,
} from "../store/index/workers-ai.ts";
import type { AiLike, KvLike, VectorizeLike } from "../store/index/workers-ai.ts";
import { UPSERT_CHUNK, createOnWrite, desiredVectorIds, syncIndex } from "../store/index/sync.ts";

export const HEAD_KEY = "retrieval:head";
export const FAILED_PREFIX = "idx-failed:";
/** Binding calls one reconcile may make: a conservative budget, well under the free plan's per-invocation limits. */
export const RECONCILE_SUBREQUEST_BUDGET = 40;
/** New lines one reconcile embeds; bounds its wall time as well as its subrequests. */
export const RECONCILE_MAX_DOCS = 200;
/** New lines one write indexes straight away: at most 11 subrequests (pathSyncCost(500) less the failure record). */
export const ON_WRITE_MAX_DOCS = 500;
/** Failed attempts at one head after which a file is skipped until the repo changes. */
export const MAX_ATTEMPTS = 3;
/** Failure records expire on their own, so a file deleted while failing leaves nothing behind for long. */
const FAILURE_TTL_SECONDS = 7 * 24 * 60 * 60;
/** The snapshot: one GitHub GraphQL call (more only for files too large to come inline, which are rare). */
const SNAPSHOT_SUBREQUESTS = 1;
const RECONCILE_MIN_INTERVAL_MS = 60_000;

/** Isolate-wide state: one reconcile at a time, and not more than one start a minute. */
const state = { running: false, lastStart: 0 };

/** Test hook: forget the isolate state. */
export function resetReconcileState(): void {
  state.running = false;
  state.lastStart = 0;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function logFailure(what: string, e: unknown): void {
  console.error(`mcp-commonplace: ${what} failed: ${message(e)}`);
}

function oneFileDocs(path: string, content: string, version: string): RetrievalDoc[] {
  return buildCorpus({ head: version, files: [{ path, content, version }] }, new Date());
}

/** RERANK = "on" (any case) turns the reranker on; anything else, or no var, leaves it off. */
export function rerankEnabled(env: Pick<Env, "RERANK">): boolean {
  return env.RERANK?.trim().toLowerCase() === "on";
}

/**
 * Worst-case subrequests for syncing one file with at most `newDocs` new lines: manifest read, embed calls
 * (100 texts each), Vectorize upserts (syncIndex sends UPSERT_CHUNK records each), one Vectorize delete, one
 * manifest write, and one write or delete of its failure record.
 */
export function pathSyncCost(newDocs: number): number {
  return 1 + Math.ceil(newDocs / WORKERS_AI_EMBED_BATCH) + Math.ceil(newDocs / UPSERT_CHUNK) + 1 + 1 + 1;
}

/** The most new lines (up to `cap`) whose worst case fits in `room` subrequests, or -1 if not even none fit. */
function newDocsWithin(room: number, cap: number): number {
  let n = cap;
  while (n >= 0 && pathSyncCost(n) > room) n--;
  return n;
}

interface Meter {
  n: number;
}

function meteredAi(ai: AiLike, meter: Meter): AiLike {
  return {
    run: (model, inputs) => {
      meter.n++;
      return ai.run(model, inputs);
    },
  };
}

function meteredVectorize(v: VectorizeLike, meter: Meter): VectorizeLike {
  return {
    query: (vector, options) => {
      meter.n++;
      return v.query(vector, options);
    },
    upsert: (vectors) => {
      meter.n++;
      return v.upsert(vectors);
    },
    deleteByIds: (ids) => {
      meter.n++;
      return v.deleteByIds(ids);
    },
  };
}

function meteredKv(kv: KvLike, meter: Meter): KvLike {
  return {
    get: (key) => {
      meter.n++;
      return kv.get(key);
    },
    put: (key, value, options) => {
      meter.n++;
      return kv.put(key, value, options);
    },
    delete: (key) => {
      meter.n++;
      return kv.delete(key);
    },
    list: (options) => {
      meter.n++;
      return kv.list(options);
    },
  };
}

interface Failure {
  count: number;
  head: string;
}

/** Every failure record, from the key metadata (one KV list call per 1,000 records). */
async function readFailures(kv: KvLike): Promise<Map<string, Failure>> {
  const out = new Map<string, Failure>();
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list({ prefix: FAILED_PREFIX, cursor });
    for (const k of page.keys) {
      const meta = k.metadata as Partial<Failure> | undefined;
      if (typeof meta?.count === "number" && typeof meta.head === "string") {
        out.set(k.name.slice(FAILED_PREFIX.length), { count: meta.count, head: meta.head });
      }
    }
    if (page.list_complete || !page.cursor) return out;
    cursor = page.cursor;
  }
}

export interface ReconcileResult {
  /** The index matches the snapshot head, apart from skipped files. */
  complete: boolean;
  /** Files brought fully up to date or cleaned up in this call. */
  paths: number;
  /** Files skipped because they failed MAX_ATTEMPTS times at this head. */
  skipped: number;
  /** Subrequests this call made, counting the snapshot as SNAPSHOT_SUBREQUESTS. */
  subrequests: number;
}

/** Brings as many out-of-date files into the index as the budget allows. Exported for tests. */
export async function reconcile(
  deps: { store: MemoryStore; ai: AiLike; vectorize: VectorizeLike; kv: KvLike },
  now: Date,
): Promise<ReconcileResult> {
  const meter: Meter = { n: SNAPSHOT_SUBREQUESTS };
  const kv = meteredKv(deps.kv, meter);
  const embedder = new WorkersAiEmbedder(meteredAi(deps.ai, meter));
  const manifest = new KvPathManifest(kv);
  const index = new VectorizeVectorIndex(meteredVectorize(deps.vectorize, meter), manifest);

  const snapshot = await deps.store.snapshot();
  if ((await kv.get(HEAD_KEY)) === snapshot.head) return { complete: true, paths: 0, skipped: 0, subrequests: meter.n };

  const byPath = new Map<string, RetrievalDoc[]>();
  for (const d of buildCorpus(snapshot, now)) byPath.set(d.path, [...(byPath.get(d.path) ?? []), d]);
  const indexed = await manifest.signatures();
  const failures = await readFailures(kv);

  const outOfDate: string[] = [];
  for (const [path, pathDocs] of byPath) {
    if (indexed.get(path) !== (await idsSignature(await desiredVectorIds(pathDocs)))) outOfDate.push(path);
  }
  // Paths still indexed but gone from the repo (or with no searchable lines left). One that could not be read is not gone.
  for (const path of indexed.keys()) if (!byPath.has(path) && !unreadAt(snapshot.unread, path)) outOfDate.push(path);

  const skippedPaths: string[] = [];
  let complete = true;
  let paths = 0;
  let docsLeft = RECONCILE_MAX_DOCS;
  for (const path of outOfDate) {
    const failure = failures.get(path);
    const attempts = failure?.head === snapshot.head ? failure.count : 0;
    if (attempts >= MAX_ATTEMPTS) {
      skippedPaths.push(path);
      continue;
    }
    const pathDocs = byPath.get(path) ?? [];
    // Keep one subrequest for the final head write.
    const n = newDocsWithin(RECONCILE_SUBREQUEST_BUDGET - 1 - meter.n, Math.min(docsLeft, pathDocs.length));
    if (n < 0 || (n === 0 && pathDocs.length > 0)) {
      complete = false;
      break;
    }
    try {
      const r = await syncIndex(pathDocs, embedder, index, { knownPaths: [path], batchSize: WORKERS_AI_EMBED_BATCH, maxNew: n });
      docsLeft -= r.embedded;
      if (r.pending > 0) complete = false;
      else paths++;
      if (failure) await kv.delete(FAILED_PREFIX + path);
    } catch (e) {
      complete = false;
      const count = attempts + 1;
      logFailure(`indexing ${path} (attempt ${count} of ${MAX_ATTEMPTS})`, e);
      await kv.put(FAILED_PREFIX + path, JSON.stringify({ count, head: snapshot.head, error: message(e).slice(0, 200) }), {
        metadata: { count, head: snapshot.head },
        expirationTtl: FAILURE_TTL_SECONDS,
      });
    }
  }
  if (complete) {
    await kv.put(HEAD_KEY, snapshot.head);
    if (skippedPaths.length > 0) {
      console.error(
        `mcp-commonplace: index is up to date except ${skippedPaths.join(", ")}, which failed ${MAX_ATTEMPTS} times; they are tried again after the next change to the repo.`,
      );
    }
  }
  return { complete, paths, skipped: skippedPaths.length, subrequests: meter.n };
}

export function retrievalDepsFromEnv(env: Env, store: MemoryStore, ctx?: Pick<ExecutionContext, "waitUntil">): RetrievalDeps | undefined {
  if (!env.AI || !env.VECTORIZE || !env.INDEX_KV) return undefined;
  const ai = env.AI as unknown as AiLike;
  const vectorize = env.VECTORIZE as unknown as VectorizeLike;
  const kv = env.INDEX_KV as unknown as KvLike;
  const embedder = new WorkersAiEmbedder(ai);
  const inner = new VectorizeVectorIndex(vectorize, new KvPathManifest(kv));
  const sync = createOnWrite({ embedder, index: inner }, oneFileDocs, {
    batchSize: WORKERS_AI_EMBED_BATCH,
    maxNew: ON_WRITE_MAX_DOCS,
  });

  function scheduleReconcile(): void {
    if (!ctx || state.running || Date.now() - state.lastStart < RECONCILE_MIN_INTERVAL_MS) return;
    state.running = true;
    state.lastStart = Date.now();
    ctx.waitUntil(
      reconcile({ store, ai, vectorize, kv }, new Date())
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
    ...(rerankEnabled(env) ? { reranker: new WorkersAiReranker(ai) } : {}),
    onWrite: async (change) => {
      const work = sync(change);
      if (!ctx) return work;
      ctx.waitUntil(work.catch((e: unknown) => logFailure("index update", e)));
    },
  };
}
