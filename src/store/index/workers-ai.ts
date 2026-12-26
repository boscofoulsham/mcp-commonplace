// Workers-side retrieval pieces: embeddings and rerank through the Workers AI binding, and a Vectorize adapter.
// Runtime-agnostic code only (no Node imports); they are tested against small fakes of the bindings.
//
// Vectorize design decisions:
// - Ids are limited to 64 bytes, our ids are not ("projects/x/areas/y.md#L1a2b3c4d@0123456789ab"). The Vectorize id
//   is the first 32 hex characters of the SHA-256 of our id; the full id and doc id live in the metadata.
// - Vectorize cannot list the ids stored for a path (the binding has no list call, and a metadata-filtered query
//   is approximate and capped at 50). So each path has a manifest: the full ids we put there, stored in KV under
//   "idx:<path>" with a short signature in the key metadata. One KV list call returns every path's signature,
//   which is how the self-heal in src/worker/retrieval.ts finds files that are out of date in a single subrequest.
//   The manifest lives in its own KV namespace (INDEX_KV), so indexing never spends the 1,000 free daily KV writes
//   that sign-ins need in OAUTH_KV.
// - The manifest changes only after Vectorize has accepted the change: vectors are written before the manifest
//   claims them, and deleted before the manifest drops them. If a Vectorize call fails or is given up on, nobody knows
//   whether it took effect, so the manifest notes its ids as "unsure" and drops the path's signature. The next sync
//   then writes those it wants again and deletes the others. A call that takes effect after it was given up on makes
//   its ids unsure once more, because a later sync may have settled them in between.
// - A manifest write that failed is remembered in memory (ManifestMemory) and made again, so KV catches up with what
//   Vectorize holds, also when an old write lands late, over a newer one.
// - Inside batch() (used by syncIndex) manifest writes are held back and made once per path at the end, so a
//   one-line edit costs one KV write, not one for the upsert and another for the delete.
// - Vectorize returns at most 50 matches when metadata comes back. A path prefix filter is applied to those, so a
//   narrow prefix can return fewer than topK; the lexical channel still covers it.
// - Vectorize mutations are applied asynchronously; a vector is searchable a few seconds after the write.
import type { EmbedKind, Embedder, Reranker, VectorRecord } from "../../core/types.ts";
import { TooSlow } from "../../core/retrieval/timeout.ts";
import type { BatchingVectorIndex } from "./sync.ts";
import { contentHash, normalise, queryText } from "./text.ts";

export const WORKERS_AI_EMBED_MODEL = "@cf/baai/bge-small-en-v1.5";
export const WORKERS_AI_RERANK_MODEL = "@cf/baai/bge-reranker-base";
/** Most texts one embeddings call accepts (the model's input schema: `text` has maxItems 100). */
export const WORKERS_AI_EMBED_BATCH = 100;
const VECTORIZE_UPSERT_CHUNK = 500;
/** Ids per Vectorize delete call. */
export const VECTORIZE_DELETE_CHUNK = 100;
const VECTORIZE_MAX_TOPK_WITH_METADATA = 50;

/** The part of the Workers AI binding we use. The real `Ai` binding satisfies it. */
export interface AiLike {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

export class WorkersAiEmbedder implements Embedder {
  readonly model = WORKERS_AI_EMBED_MODEL;
  readonly dimensions = 384;
  private readonly ai: AiLike;

  constructor(ai: AiLike) {
    this.ai = ai;
  }

  async embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]> {
    const input = kind === "query" ? texts.map(queryText) : texts;
    const out: Float32Array[] = [];
    for (let i = 0; i < input.length; i += WORKERS_AI_EMBED_BATCH) {
      const batch = input.slice(i, i + WORKERS_AI_EMBED_BATCH);
      // CLS pooling matches the local transformers.js embedder (bge uses the [CLS] token).
      const res = (await this.ai.run(this.model, { text: batch, pooling: "cls" })) as { data?: unknown; shape?: unknown } | null;
      const data = res?.data;
      if (!Array.isArray(data) || data.length !== batch.length) {
        throw new Error(`Workers AI embeddings: expected ${batch.length} vectors, got ${Array.isArray(data) ? data.length : "none"}`);
      }
      for (const row of data) {
        if (!Array.isArray(row) || row.length !== this.dimensions) {
          throw new Error(`Workers AI embeddings: expected ${this.dimensions} dimensions per vector`);
        }
        out.push(normalise(row as number[]));
      }
    }
    return out;
  }
}

export class WorkersAiReranker implements Reranker {
  readonly model = WORKERS_AI_RERANK_MODEL;
  private readonly ai: AiLike;

  constructor(ai: AiLike) {
    this.ai = ai;
  }

  async rerank(query: string, texts: string[]): Promise<number[]> {
    if (texts.length === 0) return [];
    const res = (await this.ai.run(this.model, { query, contexts: texts.map((text) => ({ text })) })) as {
      response?: { id?: number; score?: number }[];
    } | null;
    // Results name the context by its index and may come back sorted by score, so place each by id.
    const scores = new Array<number | undefined>(texts.length).fill(undefined);
    for (const r of res?.response ?? []) {
      if (typeof r.id === "number" && typeof r.score === "number" && r.id >= 0 && r.id < texts.length) scores[r.id] = r.score;
    }
    if (scores.some((s) => s === undefined)) throw new Error("Workers AI rerank: response did not score every text");
    return scores as number[];
  }
}

// ---------------------------------------------------------------------------
// Vectorize
// ---------------------------------------------------------------------------

/** The part of a VectorizeIndex binding we use. The real binding satisfies it. */
export interface VectorizeLike {
  query(
    vector: Float32Array,
    options: { topK: number; returnMetadata: "all" },
  ): Promise<{ matches: { id: string; score: number; metadata?: Record<string, unknown> }[] }>;
  upsert(vectors: { id: string; values: Float32Array; metadata: Record<string, string> }[]): Promise<unknown>;
  deleteByIds(ids: string[]): Promise<unknown>;
}

export interface PathEntry {
  ids: string[];
  /** Ids a failed call was about; they may be in `ids` too. */
  unsure: string[];
}

/** Which full ids are stored for each path. Needed because Vectorize cannot list by path. */
export interface PathManifest {
  entry(path: string): Promise<PathEntry>;
  /** No ids at all removes the entry. */
  set(path: string, ids: string[], unsure?: string[]): Promise<void>;
}

/** Order-independent signature of a set of vector ids; equal sets give equal signatures. */
export async function idsSignature(ids: string[]): Promise<string> {
  return (await contentHash([...ids].sort().join("\n"))).slice(0, 16);
}

/** The part of a KV namespace the manifest uses. */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { metadata?: unknown; expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    keys: { name: string; metadata?: unknown }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

/** What KV should hold for the paths whose last write failed. Shared by every manifest on one namespace. */
export type ManifestMemory = Map<string, { entry: PathEntry; saved: boolean; hanging: number }>;

const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);

export class KvPathManifest implements PathManifest {
  private readonly kv: KvLike;
  private readonly prefix: string;
  private readonly memory: ManifestMemory;
  private readonly onLate: (path: string) => void;

  /** `onLate` is called when a write that was given up on has ended after all; save() then puts KV right. */
  constructor(kv: KvLike, opts: { prefix?: string; memory?: ManifestMemory; onLate?: (path: string) => void } = {}) {
    this.kv = kv;
    this.prefix = opts.prefix ?? "idx:";
    this.memory = opts.memory ?? new Map();
    this.onLate = opts.onLate ?? (() => undefined);
  }

  async get(path: string): Promise<string[]> {
    return (await this.entry(path)).ids;
  }

  async entry(path: string): Promise<PathEntry> {
    const known = this.memory.get(path);
    if (known) return known.entry;
    const raw = await this.kv.get(this.prefix + path);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    if (Array.isArray(parsed)) return { ids: strings(parsed), unsure: [] };
    const both = parsed as { ids?: unknown; unsure?: unknown } | null;
    return { ids: strings(both?.ids), unsure: strings(both?.unsure) };
  }

  async set(path: string, ids: string[], unsure: string[] = []): Promise<void> {
    const entry = { ids, unsure };
    try {
      if (unsure.length > 0) await this.kv.put(this.prefix + path, JSON.stringify(entry), { metadata: { sig: "" } });
      else if (ids.length === 0) await this.kv.delete(this.prefix + path);
      else await this.kv.put(this.prefix + path, JSON.stringify(ids), { metadata: { sig: await idsSignature(ids) } });
    } catch (e) {
      const note = this.memory.get(path) ?? { entry, saved: false, hanging: 0 };
      Object.assign(note, { entry, saved: false });
      this.memory.set(path, note);
      if (e instanceof TooSlow && e.landed) {
        note.hanging++;
        const ended = (): void => {
          note.hanging--;
          note.saved = false;
          this.onLate(path);
        };
        e.landed.then(ended, ended);
      }
      throw e;
    }
    const note = this.memory.get(path);
    if (!note) return;
    Object.assign(note, { entry, saved: true });
    if (note.hanging === 0) this.memory.delete(path);
  }

  /** Makes the path's last write again if KV may not have it. */
  async save(path: string): Promise<void> {
    const note = this.memory.get(path);
    if (note && !note.saved) await this.set(path, note.entry.ids, note.entry.unsure);
  }

  /** path to signature for every indexed path, in one KV list call per 1000 paths. */
  async signatures(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await this.kv.list({ prefix: this.prefix, cursor });
      for (const k of page.keys) {
        const sig = (k.metadata as { sig?: unknown } | undefined)?.sig;
        out.set(k.name.slice(this.prefix.length), typeof sig === "string" ? sig : "");
      }
      if (page.list_complete || !page.cursor) break;
      cursor = page.cursor;
    }
    for (const [path, note] of this.memory) if (!note.saved) out.set(path, "");
    return out;
  }
}

/** Paths have no "#" (the path rules only allow slugs), so the path is everything before the first one. */
function pathOfId(id: string): string {
  const hash = id.indexOf("#");
  return hash === -1 ? id : id.slice(0, hash);
}

interface Known {
  ids: Set<string>;
  unsure: Set<string>;
}

function groupByPath(ids: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const id of ids) {
    const list = out.get(pathOfId(id));
    if (list) list.push(id);
    else out.set(pathOfId(id), [id]);
  }
  return out;
}

export class VectorizeVectorIndex implements BatchingVectorIndex {
  private readonly binding: VectorizeLike;
  private readonly manifest: PathManifest;
  private readonly onLate: (ids: string[]) => void;
  /** Manifest contents as this instance read or wrote them. So one instance serves one piece of work, not a whole request. */
  private readonly known = new Map<string, Known>();
  /** Inside batch(): the new state of every path changed so far, written when the batch ends. */
  private held?: Map<string, Known>;

  /** `onLate` is called with the ids of a call that was given up on and took effect after all: pass them to doubt(). */
  constructor(binding: VectorizeLike, manifest: PathManifest, onLate: (ids: string[]) => void = () => undefined) {
    this.binding = binding;
    this.manifest = manifest;
    this.onLate = onLate;
  }

  private async current(path: string): Promise<Known> {
    const now = this.held?.get(path) ?? this.known.get(path);
    if (now) return now;
    const entry = await this.manifest.entry(path);
    const read = { ids: new Set(entry.ids), unsure: new Set(entry.unsure) };
    this.known.set(path, read);
    return read;
  }

  /** Records a path's new state: held back inside a batch, otherwise written now. */
  private async commit(path: string, state: Known): Promise<void> {
    if (this.held) {
      this.held.set(path, state);
      return;
    }
    await this.manifest.set(path, [...state.ids], [...state.unsure]);
    this.known.set(path, state);
  }

  /** Notes that nobody knows whether these ids are stored. */
  async doubt(ids: string[]): Promise<void> {
    for (const [path, some] of groupByPath(ids)) {
      const { ids: stored, unsure } = await this.current(path);
      if (some.every((id) => unsure.has(id))) continue;
      await this.commit(path, { ids: stored, unsure: new Set([...unsure, ...some]) });
    }
  }

  /** One Vectorize call that changes these ids. */
  private async change(ids: string[], call: () => Promise<unknown>): Promise<void> {
    try {
      await call();
    } catch (e) {
      if (e instanceof TooSlow) e.landed?.then(() => this.onLate(ids), () => undefined);
      // The first error is the one to report. If this fails too, the manifest's memory has it.
      await this.doubt(ids).catch(() => undefined);
      throw e;
    }
  }

  /** One manifest write per changed path when `fn` ends. If it fails, what did succeed is still recorded. */
  async batch<T>(fn: () => Promise<T>): Promise<T> {
    if (this.held) return fn(); // nested: the outer batch writes
    const held = new Map<string, Known>();
    this.held = held;
    const write = async (): Promise<void> => {
      this.held = undefined;
      await Promise.all([...held].map(([path, state]) => this.commit(path, state)));
    };
    let out: T;
    try {
      out = await fn();
    } catch (e) {
      await write().catch(() => undefined);
      throw e;
    }
    await write();
    return out;
  }

  async upsert(records: VectorRecord[]): Promise<void> {
    const rows = await Promise.all(
      records.map(async (r) => ({
        id: (await contentHash(r.id)).slice(0, 32),
        values: r.values,
        metadata: { ...r.metadata, id: r.id },
      })),
    );
    for (let i = 0; i < rows.length; i += VECTORIZE_UPSERT_CHUNK) {
      const chunk = rows.slice(i, i + VECTORIZE_UPSERT_CHUNK);
      const ids = chunk.map((r) => r.metadata.id);
      await this.change(ids, () => this.binding.upsert(chunk));
      for (const [path, some] of groupByPath(ids)) {
        const now = await this.current(path);
        const done = new Set(some);
        await this.commit(path, { ids: new Set([...now.ids, ...some]), unsure: new Set([...now.unsure].filter((id) => !done.has(id))) });
      }
    }
  }

  async deleteByIds(ids: string[]): Promise<void> {
    for (let i = 0; i < ids.length; i += VECTORIZE_DELETE_CHUNK) {
      const chunk = ids.slice(i, i + VECTORIZE_DELETE_CHUNK);
      const hashed = await Promise.all(chunk.map(async (id) => (await contentHash(id)).slice(0, 32)));
      await this.change(chunk, () => this.binding.deleteByIds(hashed));
      for (const [path, some] of groupByPath(chunk)) {
        const now = await this.current(path);
        const gone = new Set(some);
        const left = (set: Set<string>): Set<string> => new Set([...set].filter((id) => !gone.has(id)));
        await this.commit(path, { ids: left(now.ids), unsure: left(now.unsure) });
      }
    }
  }

  async query(vector: Float32Array, topK: number, filter?: { pathPrefix?: string }) {
    if (topK <= 0) return [];
    const res = await this.binding.query(vector, {
      topK: Math.min(topK, VECTORIZE_MAX_TOPK_WITH_METADATA),
      returnMetadata: "all",
    });
    const prefix = filter?.pathPrefix;
    const hits: { id: string; score: number; docId: string }[] = [];
    for (const m of res.matches) {
      const meta = m.metadata ?? {};
      if (typeof meta.id !== "string" || typeof meta.docId !== "string") continue;
      if (prefix && !(typeof meta.path === "string" && meta.path.startsWith(prefix))) continue;
      hits.push({ id: meta.id, score: m.score, docId: meta.docId });
    }
    return hits;
  }

  async idsForPath(path: string): Promise<string[]> {
    return [...(await this.current(path)).ids];
  }

  async unsureForPath(path: string): Promise<string[]> {
    return [...(await this.current(path)).unsure];
  }
}
