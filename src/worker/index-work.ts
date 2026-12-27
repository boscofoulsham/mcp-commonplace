// How work on the vector index is run: one piece at a time, and never for longer than it is allowed.
//
// - One queue per INDEX_KV namespace. A file's manifest is read, changed and written back, so two updates of one file at
//   the same time would lose each other's entries. A piece of work here is one file, so a write waits for at most one
//   file of a running reconcile.
// - Cloudflare sets no time limit on a call to its own services, and a call was seen never to answer. So each call has
//   one, and so has each piece of work. Whoever waits in the queue also has a clock of its own: work that was cut off
//   with its request never reports back, and must not hold up the rest.
// - Work that is past its time makes no more calls, so it cannot write over what came after it. What a call does that
//   lands after its time is dealt with in src/store/index/workers-ai.ts ("unsure").
import { inTime, TooSlow } from "../core/retrieval/timeout.ts";
import { KvPathManifest, VectorizeVectorIndex, WorkersAiEmbedder } from "../store/index/workers-ai.ts";
import type { AiLike, KvLike, ManifestMemory, VectorizeLike } from "../store/index/workers-ai.ts";

/** Milliseconds. A plain object so that tests need not wait. */
export const TIMING = {
  /** One call to Workers AI, Vectorize or KV. They normally take well under a second. */
  call: 10_000,
  /** One piece of work: at most 500 new lines, so 5 embeddings calls and 3 upserts plus the bookkeeping. */
  piece: 40_000,
  /** Kept back within a piece for writing the manifest, which matters most when the rest was slow. */
  bookkeeping: 10_000,
  /** The memory snapshot from GitHub. */
  snapshot: 25_000,
  /** One reconcile from start to end. After this another one may start. */
  pass: 180_000,
  /** Between the starts of two reconciles. */
  between: 60_000,
};

export interface Bindings {
  ai: AiLike;
  vectorize: VectorizeLike;
  kv: KvLike;
}

/** Counts binding calls. */
export interface Meter {
  n: number;
}

/** The bindings with a time limit on every call. `until` is when the work around them ends (Date.now() time). */
export function limited(b: Bindings, meter: Meter, until: number, keepBack = 0): Bindings {
  const call = async <T>(what: string, end: number, run: () => Promise<T>): Promise<T> => {
    const ms = Math.min(TIMING.call, end - Date.now());
    if (ms <= 0) throw new TooSlow(`no time left for ${what}`);
    meter.n++;
    const answer = run();
    try {
      return await inTime(ms, () => answer);
    } catch (e) {
      throw e instanceof TooSlow ? new TooSlow(`${what} did not answer within ${ms} ms`, answer) : e;
    }
  };
  const early = until - keepBack;
  return {
    ai: { run: (model, inputs) => call("Workers AI", early, () => b.ai.run(model, inputs)) },
    vectorize: {
      query: (vector, options) => call("Vectorize query", early, () => b.vectorize.query(vector, options)),
      upsert: (vectors) => call("Vectorize upsert", early, () => b.vectorize.upsert(vectors)),
      deleteByIds: (ids) => call("Vectorize delete", early, () => b.vectorize.deleteByIds(ids)),
    },
    kv: {
      get: (key) => call("KV read", until, () => b.kv.get(key)),
      put: (key, value, options) => call("KV write", until, () => b.kv.put(key, value, options)),
      delete: (key) => call("KV delete", until, () => b.kv.delete(key)),
      list: (options) => call("KV list", until, () => b.kv.list(options)),
    },
  };
}

/** What one piece of work gets to work with. */
export interface Piece {
  embedder: WorkersAiEmbedder;
  index: VectorizeVectorIndex;
  manifest: KvPathManifest;
  kv: KvLike;
}

export class IndexWork {
  private last: { done: Promise<void>; until: number } | undefined;
  private clock = 0;
  private readonly writes = new Map<string, number>();
  private readonly memory: ManifestMemory = new Map();
  /** The index may differ from what "retrieval:head" in KV says, so a reconcile must look at every file. Outlives a failed recheck(). */
  private suspect = false;
  /** Ids of late Vectorize calls that no manifest lists as unsure yet. */
  private readonly landed = new Set<string>();
  /** Takes "retrieval:head" out of KV, for when this isolate is gone. */
  private readonly recheck: (kv: KvLike) => Promise<void>;

  constructor(recheck: (kv: KvLike) => Promise<void>) {
    this.recheck = recheck;
  }

  /** Runs `work` after everything queued before it has ended or used up its time. */
  async run<T>(b: Bindings, meter: Meter, work: (piece: Piece) => Promise<T>): Promise<T> {
    const before = this.last;
    let end = (): void => undefined;
    const mine = { done: new Promise<void>((resolve) => (end = resolve)), until: Math.max(before?.until ?? 0, Date.now()) + TIMING.piece };
    this.last = mine;
    try {
      if (before && before.until > Date.now()) {
        await inTime(before.until - Date.now(), () => before.done).catch(() => console.error("mcp-commonplace: index work before this did not end in time; going on without it"));
      }
      const until = Date.now() + TIMING.piece;
      const piece = this.piece(limited(b, meter, until, TIMING.bookkeeping), b);
      return await inTime(TIMING.piece, async () => {
        await this.noteLanded(piece);
        return work(piece);
      });
    } finally {
      end();
      if (this.last === mine) this.last = undefined;
    }
  }

  private piece(calls: Bindings, b: Bindings): Piece {
    const manifest = new KvPathManifest(calls.kv, { memory: this.memory, onLate: (path) => this.later(b, (p) => p.manifest.save(path)) });
    const index = new VectorizeVectorIndex(calls.vectorize, manifest, (ids) => {
      for (const id of ids) this.landed.add(id);
      this.later(b, () => Promise.resolve()); // run() notes them first
    });
    return { embedder: new WorkersAiEmbedder(calls.ai), index, manifest, kv: calls.kv };
  }

  /** If this fails, the next piece of work tries again. */
  private async noteLanded(piece: Piece): Promise<void> {
    const ids = [...this.landed];
    if (ids.length === 0) return;
    try {
      await piece.index.doubt(ids);
      for (const id of ids) this.landed.delete(id);
    } catch (e) {
      console.error(`mcp-commonplace: noting a late index call failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** A call that was given up on has ended after all. */
  private later(b: Bindings, work: (piece: Piece) => Promise<void>): void {
    this.distrust();
    this.run(b, { n: 0 }, async (piece) => {
      await work(piece);
      await this.recheck(piece.kv);
    }).catch((e: unknown) => console.error(`mcp-commonplace: following up on a late index call failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  /** Something happened outside the order of the queue: no reconcile that has started may call the index complete, and the next one must look. */
  distrust(): void {
    this.clock++;
    this.suspect = true;
  }

  isSuspect(): boolean {
    return this.suspect;
  }

  /** A reconcile has seen every file, and nothing happened since it started. */
  trust(): void {
    if (this.landed.size === 0) this.suspect = false;
  }

  /** The time on this queue's own clock, for writtenSince(). */
  now(): number {
    return this.clock;
  }

  /** Notes that a write to `path` has queued its own update. */
  wrote(path: string): void {
    this.writes.set(path, ++this.clock);
  }

  /** Whether an update of `path` was queued after `time`, from a newer text than a snapshot of then. Without a path: whether anything was. */
  writtenSince(time: number, path?: string): boolean {
    return path === undefined ? this.clock > time : (this.writes.get(path) ?? 0) > time;
  }
}
