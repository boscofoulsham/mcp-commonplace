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
//   isolate (and then at most once a minute) starts a reconcile in waitUntil, and so does the nightly job. It compares
//   the current head with "retrieval:head" in KV (the last head that was fully indexed). If they differ it lists the
//   signature of every indexed path, picks the files whose signature differs plus indexed paths that no longer exist,
//   and indexes as many of them as fit its budget. A later one continues where the last one stopped, and
//   "retrieval:head" is written only when nothing is left.
// All of it goes through the queue in index-work.ts, one file at a time and with a time limit on every call.
//
// Workers limits. "Workers on the free plan remain limited to 50 external subrequests and 1000 subrequests to
// Cloudflare services per invocation" (developers.cloudflare.com/changelog/post/2026-02-11-subrequests-limit/). The
// pages name R2, KV and D1 as examples; Workers AI and Vectorize are Cloudflare services too, though no page lists them
// by name. So a reconcile may make RECONCILE_SUBREQUEST_BUDGET (900) binding calls, and the snapshot is its one external
// call. Should Cloudflare count some of them against the 50 after all, the call fails with "Too many subrequests": the
// pass then ends without blaming the file, keeps what it has done, and the next one goes on from there.
//
// Before each file it checks that the worst case for that file (pathSyncCost) still fits, and embeds at most
// RECONCILE_MAX_DOCS new lines per pass, DOCS_PER_PIECE at a time. That is about 200 neurons of the 10,000 a day that
// are free. Embedding is batched 100 texts per AI call (the model's documented maximum). A file that fails or gets no
// answer in time is recorded under "idx-failed:<path>" with a count and the head; after MAX_ATTEMPTS failures at one
// head it is skipped, so the files after it still get indexed, and it is tried again once the repo changes. When
// SAME_ERROR_FILES files in a row fail with the same error a service is probably down, and the pass ends. Files that
// failed before go last, the latest failure last of all, so neither an outage nor a few bad files keep the others out. The limit of this: an outage that
// lasts through MAX_ATTEMPTS passes over the same file, which needs only a few minutes when just one or two files are
// out of date, leaves it out until the next change to the repo. Keyword search still finds its lines.
import { buildCorpus, fileCorpus } from "../core/retrieval/index.ts";
import { inTime, TooSlow } from "../core/retrieval/timeout.ts";
import type { MemoryStore, RetrievalDeps, RetrievalDoc, VectorIndex } from "../core/types.ts";
import { unreadAt } from "../core/unread.ts";
import {
  KvPathManifest,
  VECTORIZE_DELETE_CHUNK,
  VectorizeVectorIndex,
  WORKERS_AI_EMBED_BATCH,
  WorkersAiEmbedder,
  WorkersAiReranker,
  idsSignature,
} from "../store/index/workers-ai.ts";
import type { AiLike, KvLike, VectorizeLike } from "../store/index/workers-ai.ts";
import { UPSERT_CHUNK, desiredVectorIds, syncIndex, type SyncResult } from "../store/index/sync.ts";
import { IndexWork, limited, TIMING, type Bindings, type Meter, type Piece } from "./index-work.ts";

export const HEAD_KEY = "retrieval:head";
export const FAILED_PREFIX = "idx-failed:";
/** Binding calls one reconcile may make: under the 1,000 of the free plan, with room for the request that started it. */
export const RECONCILE_SUBREQUEST_BUDGET = 900;
/** New lines one reconcile embeds; bounds its CPU and wall time as well as its calls. */
export const RECONCILE_MAX_DOCS = 2500;
/** New lines indexed as one piece of work, so that it ends well within its time. */
export const DOCS_PER_PIECE = 500;
/** New lines one write indexes straight away; a reconcile does the rest. */
export const ON_WRITE_MAX_DOCS = DOCS_PER_PIECE;
/** Files in a row that fail with the same error after which a reconcile stops: that is a service that is down, not the files. */
export const SAME_ERROR_FILES = 3;
/** Files that got no answer in time after which a reconcile stops: the service is not answering anybody. */
export const MAX_TIMEOUTS = 3;
/** Failed attempts at one head after which a file is skipped until the repo changes. */
export const MAX_ATTEMPTS = 3;
/** Failure records expire on their own, so a file deleted while failing leaves nothing behind for long. */
const FAILURE_TTL_SECONDS = 30 * 24 * 60 * 60;
/** The snapshot: one GitHub GraphQL call (more only for files too large to come inline, which are rare). */
const SNAPSHOT_SUBREQUESTS = 1;

/** Isolate-wide state: one reconcile at a time (`until` is when a running one has used up its time), and not more than one start a minute. */
const state: { pass: object | undefined; until: number; lastStart: number } = { pass: undefined, until: 0, lastStart: 0 };

/** One queue per KV namespace, which in a deployed Worker is one. */
const queues = new WeakMap<KvLike, IndexWork>();

function workOn(kv: KvLike): IndexWork {
  let work = queues.get(kv);
  if (!work) queues.set(kv, (work = new IndexWork((calls) => calls.delete(HEAD_KEY))));
  return work;
}

/** Test hook: forget the isolate state. */
export function resetReconcileState(): void {
  Object.assign(state, { pass: undefined, until: 0, lastStart: 0 });
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function logFailure(what: string, e: unknown): void {
  console.error(`mcp-commonplace: ${what} failed: ${message(e)}`);
}

/** RERANK = "on" (any case) turns the reranker on; anything else, or no var, leaves it off. */
export function rerankEnabled(env: Pick<Env, "RERANK">): boolean {
  return env.RERANK?.trim().toLowerCase() === "on";
}

/**
 * Worst-case binding calls for syncing one file with at most `newDocs` new lines and `stored` ids in its manifest:
 * manifest read, embed calls (100 texts each), Vectorize upserts (syncIndex sends UPSERT_CHUNK records each), Vectorize
 * deletes (100 ids each), one manifest write, and one write or delete of its failure record.
 */
export function pathSyncCost(newDocs: number, stored: number): number {
  return 1 + Math.ceil(newDocs / WORKERS_AI_EMBED_BATCH) + Math.ceil(newDocs / UPSERT_CHUNK) + Math.ceil(stored / VECTORIZE_DELETE_CHUNK) + 1 + 1;
}

/** The most new lines (up to `cap`) whose worst case fits in `room` calls, or -1 if not even none fit. */
function newDocsWithin(room: number, cap: number, stored: number): number {
  let n = cap;
  while (n >= 0 && pathSyncCost(n, stored) > room) n--;
  return n;
}

interface Failure {
  count: number;
  head: string;
  /** When it last failed, in ms. 0 in records of older versions. */
  at: number;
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
        out.set(k.name.slice(FAILED_PREFIX.length), { count: meta.count, head: meta.head, at: typeof meta.at === "number" ? meta.at : 0 });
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

/** Brings one file's vectors in line with `docs`, at most `maxNew` new lines of them. */
async function syncPath(piece: Piece, path: string, docs: RetrievalDoc[], maxNew: number): Promise<SyncResult> {
  const result = await syncIndex(docs, piece.embedder, piece.index, { knownPaths: [path], batchSize: WORKERS_AI_EMBED_BATCH, maxNew });
  await piece.manifest.save(path);
  return result;
}

/** Cloudflare refuses further calls in this invocation (both wordings are in use), so nothing more can be done in it. */
function outOfCalls(e: unknown): boolean {
  return /too many (subrequests|api requests)/i.test(message(e));
}

/** Brings as many out-of-date files into the index as the budget allows. */
export async function reconcile(deps: { store: MemoryStore } & Bindings, now: Date): Promise<ReconcileResult> {
  const meter: Meter = { n: SNAPSHOT_SUBREQUESTS };
  const until = Date.now() + TIMING.pass;
  // No file is started that could not be finished, with its failure record, before the pass has used up its time.
  const lastCall = until - 2 * TIMING.piece - TIMING.call;
  const work = workOn(deps.kv);
  const since = work.now();
  const { kv } = limited(deps, meter, until);

  const snapshot = await inTime(TIMING.snapshot, () => deps.store.snapshot());
  if (!work.isSuspect() && (await kv.get(HEAD_KEY)) === snapshot.head) return { complete: true, paths: 0, skipped: 0, subrequests: meter.n };

  const byPath = new Map<string, RetrievalDoc[]>();
  for (const d of buildCorpus(snapshot, now)) {
    const docs = byPath.get(d.path);
    if (docs) docs.push(d);
    else byPath.set(d.path, [d]);
  }
  const indexed = await work.run(deps, meter, (piece) => piece.manifest.signatures());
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
  let timeouts = 0;
  let docsLeft = RECONCILE_MAX_DOCS;

  /** One piece of work on one file. "stop" ends the pass, "leave" goes on to the next file. */
  const onePiece = (path: string, pathDocs: RetrievalDoc[]): Promise<"stop" | "leave" | "more" | "done"> =>
    work.run(deps, meter, async (piece) => {
      if (Date.now() > until - TIMING.piece) return "stop";
      // The write that came in since has its own update, from a newer text than this snapshot's.
      if (work.writtenSince(since, path)) return "leave";
      // Keep one call for the final head write.
      const room = RECONCILE_SUBREQUEST_BUDGET - 1 - meter.n;
      const cap = Math.min(docsLeft, pathDocs.length, DOCS_PER_PIECE);
      const enough = (n: number): boolean => n > 0 || (n === 0 && pathDocs.length === 0);
      if (!enough(newDocsWithin(room, cap, 0))) return "stop";
      const stored = (await piece.index.idsForPath(path)).length + (await piece.index.unsureForPath(path)).length;
      const n = newDocsWithin(room, cap, stored);
      if (!enough(n)) return "stop";
      const r = await syncPath(piece, path, pathDocs, n);
      docsLeft -= r.embedded;
      return r.pending > 0 ? "more" : "done";
    });

  const attemptsOn = (path: string): number => {
    const f = failures.get(path);
    return f?.head === snapshot.head ? f.count : 0;
  };
  // Files that never failed first, then the one that has waited longest since it failed, whatever the head was. So every
  // file gets its turn, also when a pass stops early, the object has restarted or the repo has changed in between.
  const lastFailed = (path: string): number => failures.get(path)?.at ?? -1;
  outOfDate.sort((a, b) => lastFailed(a) - lastFailed(b));
  /** Failures in a row with the same error. */
  let streak = { error: "", files: 0 };
  for (const path of outOfDate) {
    const attempts = attemptsOn(path);
    if (attempts >= MAX_ATTEMPTS) {
      skippedPaths.push(path);
      continue;
    }
    let step: "stop" | "leave" | "more" | "done" = "more";
    try {
      while (step === "more") step = Date.now() > lastCall ? "stop" : await onePiece(path, byPath.get(path) ?? []);
      if (step === "done") {
        paths++;
        streak = { error: "", files: 0 };
        if (failures.has(path)) await kv.delete(FAILED_PREFIX + path);
      }
    } catch (e) {
      complete = false;
      if (outOfCalls(e)) {
        logFailure("index reconcile, which goes on in the next one,", e);
        break;
      }
      const count = attempts + 1;
      logFailure(`indexing ${path} (attempt ${count} of ${MAX_ATTEMPTS})`, e);
      try {
        await kv.put(FAILED_PREFIX + path, JSON.stringify({ count, head: snapshot.head, error: message(e).slice(0, 200) }), {
          metadata: { count, head: snapshot.head, at: Date.now() },
          expirationTtl: FAILURE_TTL_SECONDS,
        });
      } catch (e2) {
        logFailure(`recording that ${path} failed`, e2);
      }
      const error = message(e).replace(/\d+/g, "#"); // request numbers and milliseconds differ
      streak = { error, files: streak.error === error ? streak.files + 1 : 1 };
      if (streak.files >= SAME_ERROR_FILES) {
        console.error(`mcp-commonplace: ${SAME_ERROR_FILES} files in a row failed the same way, so a service seems to be down; the next pass goes on with other files`);
        break;
      }
      if (e instanceof TooSlow && ++timeouts >= MAX_TIMEOUTS) break;
      continue;
    }
    if (step !== "done") complete = false;
    if (step === "stop") break;
  }
  if (complete) {
    complete = await work.run(deps, meter, async (piece) => {
      if (work.writtenSince(since) || Date.now() > until - TIMING.piece) return false;
      try {
        await piece.kv.put(HEAD_KEY, snapshot.head);
      } catch (e) {
        // It may still land, on top of a newer state.
        if (e instanceof TooSlow) e.landed?.then(() => work.distrust(), () => undefined);
        throw e;
      }
      work.trust();
      return true;
    });
  }
  if (complete && skippedPaths.length > 0) {
    console.error(
      `mcp-commonplace: index is up to date except ${skippedPaths.join(", ")}, which failed ${MAX_ATTEMPTS} times; they are tried again after the next change to the repo.`,
    );
  }
  return { complete, paths, skipped: skippedPaths.length, subrequests: meter.n };
}

/** Runs a reconcile unless one is running, and logs what it did. One that has used up its time no longer counts as running. */
async function runPass(deps: { store: MemoryStore } & Bindings, now: Date): Promise<void> {
  if (state.pass && Date.now() < state.until) return;
  if (state.pass) console.error("mcp-commonplace: the last index reconcile never ended; starting another");
  const pass = {};
  Object.assign(state, { pass, until: Date.now() + TIMING.pass, lastStart: Date.now() });
  try {
    const r = await inTime(TIMING.pass, () => reconcile(deps, now));
    if (r.paths > 0 || !r.complete) {
      console.log(`mcp-commonplace: index reconcile: ${r.paths} files done, ${r.complete ? "complete" : "more to do"}, ${r.subrequests} calls`);
    }
  } catch (e) {
    logFailure("index reconcile", e);
  } finally {
    if (state.pass === pass) state.pass = undefined;
  }
}

function bindingsFrom(env: Env): Bindings | undefined {
  if (!env.AI || !env.VECTORIZE || !env.INDEX_KV) return undefined;
  return { ai: env.AI as unknown as AiLike, vectorize: env.VECTORIZE as unknown as VectorizeLike, kv: env.INDEX_KV as unknown as KvLike };
}

/** The nightly reconcile (SCHEDULED_JOBS in serve.ts), so the index also fills and catches up when nobody searches. */
export async function nightlyIndex(env: Env, store: MemoryStore, now: Date): Promise<void> {
  const bindings = bindingsFrom(env);
  if (bindings) await runPass({ store, ...bindings }, now);
}

/** `reconcile: false` keeps a search in this request from starting a reconcile. */
export function retrievalDepsFromEnv(
  env: Env,
  store: MemoryStore,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  opts: { reconcile?: boolean } = {},
): RetrievalDeps | undefined {
  const bindings = bindingsFrom(env);
  if (!bindings) return undefined;
  const { ai, vectorize, kv } = bindings;
  // For searching only, which has a time limit of its own (src/core/retrieval/timeout.ts).
  const embedder = new WorkersAiEmbedder(ai);
  const inner = new VectorizeVectorIndex(vectorize, new KvPathManifest(kv));
  const work = workOn(kv);

  async function update(path: string, docs: RetrievalDoc[]): Promise<void> {
    work.wrote(path);
    try {
      await work.run({ ai, vectorize, kv }, { n: 0 }, (piece) => syncPath(piece, path, docs, ON_WRITE_MAX_DOCS));
    } catch (e) {
      work.distrust();
      throw e;
    }
  }

  function scheduleReconcile(): void {
    if (ctx && opts.reconcile !== false && Date.now() - state.lastStart >= TIMING.between) ctx.waitUntil(runPass({ store, ai, vectorize, kv }, new Date()));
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
    onWrite: async ({ path, content, version }) => {
      const done = update(path, content === null || version === null ? [] : fileCorpus(path, content, version));
      if (!ctx) return done;
      ctx.waitUntil(done.catch((e: unknown) => logFailure("index update", e)));
    },
  };
}
