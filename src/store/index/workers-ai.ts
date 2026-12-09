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
//   Writes keep the manifest honest: vectors are written before the manifest claims them, and the manifest drops
//   ids before the vectors are deleted, so a failure leaves orphan vectors (harmless, never returned as hits for a
//   doc that exists) and never a manifest entry for a vector that is missing.
// - Vectorize returns at most 50 matches when metadata comes back. A path prefix filter is applied to those, so a
//   narrow prefix can return fewer than topK; the lexical channel still covers it.
// - Vectorize mutations are applied asynchronously; a vector is searchable a few seconds after the write.
import type { EmbedKind, Embedder, Reranker, VectorIndex, VectorRecord } from "../../core/types.ts";
import { contentHash, normalise, queryText } from "./text.ts";

export const WORKERS_AI_EMBED_MODEL = "@cf/baai/bge-small-en-v1.5";
export const WORKERS_AI_RERANK_MODEL = "@cf/baai/bge-reranker-base";
const EMBED_BATCH = 100;
const VECTORIZE_UPSERT_CHUNK = 500;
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
    for (let i = 0; i < input.length; i += EMBED_BATCH) {
      const batch = input.slice(i, i + EMBED_BATCH);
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

/** Which full ids are stored for each path. Needed because Vectorize cannot list by path. */
export interface PathManifest {
  get(path: string): Promise<string[]>;
  /** An empty list removes the entry. */
  set(path: string, ids: string[]): Promise<void>;
}

/** Order-independent signature of a set of vector ids; equal sets give equal signatures. */
export async function idsSignature(ids: string[]): Promise<string> {
  return (await contentHash([...ids].sort().join("\n"))).slice(0, 16);
}

/** The part of a KV namespace the manifest uses. */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { metadata?: unknown }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    keys: { name: string; metadata?: unknown }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

export class KvPathManifest implements PathManifest {
  private readonly kv: KvLike;
  private readonly prefix: string;

  constructor(kv: KvLike, prefix = "idx:") {
    this.kv = kv;
    this.prefix = prefix;
  }

  async get(path: string): Promise<string[]> {
    const raw = await this.kv.get(this.prefix + path);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  }

  async set(path: string, ids: string[]): Promise<void> {
    if (ids.length === 0) await this.kv.delete(this.prefix + path);
    else await this.kv.put(this.prefix + path, JSON.stringify(ids), { metadata: { sig: await idsSignature(ids) } });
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
      if (page.list_complete || !page.cursor) return out;
      cursor = page.cursor;
    }
  }
}

/** Paths have no "#" (the path rules only allow slugs), so the path is everything before the first one. */
function pathOfId(id: string): string {
  const hash = id.indexOf("#");
  return hash === -1 ? id : id.slice(0, hash);
}

export class VectorizeVectorIndex implements VectorIndex {
  private readonly binding: VectorizeLike;
  private readonly manifest: PathManifest;
  /** Manifest contents already read or written by this instance (one instance serves one request). */
  private readonly known = new Map<string, Set<string>>();

  constructor(binding: VectorizeLike, manifest: PathManifest) {
    this.binding = binding;
    this.manifest = manifest;
  }

  private async idSet(path: string): Promise<Set<string>> {
    let set = this.known.get(path);
    if (!set) {
      set = new Set(await this.manifest.get(path));
      this.known.set(path, set);
    }
    return set;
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
      await this.binding.upsert(rows.slice(i, i + VECTORIZE_UPSERT_CHUNK));
    }
    const byPath = new Map<string, string[]>();
    for (const r of records) byPath.set(r.metadata.path, [...(byPath.get(r.metadata.path) ?? []), r.id]);
    for (const [path, ids] of byPath) {
      const set = await this.idSet(path);
      for (const id of ids) set.add(id);
      await this.manifest.set(path, [...set]);
    }
  }

  async deleteByIds(ids: string[]): Promise<void> {
    const byPath = new Map<string, string[]>();
    for (const id of ids) byPath.set(pathOfId(id), [...(byPath.get(pathOfId(id)) ?? []), id]);
    for (const [path, gone] of byPath) {
      const set = await this.idSet(path);
      for (const id of gone) set.delete(id);
      await this.manifest.set(path, [...set]);
    }
    const hashed = await Promise.all(ids.map(async (id) => (await contentHash(id)).slice(0, 32)));
    if (hashed.length > 0) await this.binding.deleteByIds(hashed);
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
    return [...(await this.idSet(path))];
  }
}
