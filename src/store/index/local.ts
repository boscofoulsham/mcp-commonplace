// Node-only: the same bge-small-en-v1.5 model as production (through transformers.js), a brute-force
// in-memory vector index and an on-disk embedding cache. The Worker never imports this file, so
// transformers.js stays a development dependency (DESIGN 7.8).
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { EmbedKind, Embedder, VectorIndex, VectorRecord } from "../../core/types.ts";
import type { EmbeddingCache } from "./sync.ts";
import { normalise, queryText } from "./text.ts";

export const LOCAL_MODEL = "Xenova/bge-small-en-v1.5";
export const LOCAL_DIMENSIONS = 384;

/** `.cache` at the repo root; it is git-ignored. Callers can pass their own directory instead. */
export const DEFAULT_CACHE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".cache");

interface Extractor {
  (texts: string[], opts: { pooling: "cls"; normalize: boolean }): Promise<{ data: ArrayLike<number>; dims: number[] }>;
}

export interface LocalEmbedderOptions {
  /** Where model files are cached. Default `<DEFAULT_CACHE_DIR>/models`. */
  modelDir?: string;
  /** Texts per forward pass. Default 16. */
  batchSize?: number;
}

export class LocalEmbedder implements Embedder {
  readonly model = LOCAL_MODEL;
  readonly dimensions = LOCAL_DIMENSIONS;
  private readonly modelDir: string;
  private readonly batchSize: number;
  private extractor?: Promise<Extractor>;

  constructor(opts: LocalEmbedderOptions = {}) {
    this.modelDir = opts.modelDir ?? join(DEFAULT_CACHE_DIR, "models");
    this.batchSize = Math.max(1, opts.batchSize ?? 16);
  }

  private load(): Promise<Extractor> {
    this.extractor ??= (async () => {
      let tf: typeof import("@huggingface/transformers");
      try {
        tf = await import("@huggingface/transformers");
      } catch (e) {
        throw new Error(
          `The local embedding model needs the optional package @huggingface/transformers, which could not be loaded (${e instanceof Error ? e.message : String(e)}). Install it with "npm install @huggingface/transformers" or run without it for lexical search.`,
          { cause: e },
        );
      }
      tf.env.cacheDir = this.modelDir;
      // q8: the ~34 MB quantised weights. bge uses the [CLS] token as the sentence vector.
      return (await tf.pipeline("feature-extraction", this.model, { dtype: "q8" })) as unknown as Extractor;
    })();
    // A failed load must not be cached: the next call tries again.
    this.extractor.catch(() => {
      this.extractor = undefined;
    });
    return this.extractor;
  }

  async embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const extract = await this.load();
    const input = kind === "query" ? texts.map(queryText) : texts;
    const out: Float32Array[] = [];
    for (let i = 0; i < input.length; i += this.batchSize) {
      const batch = input.slice(i, i + this.batchSize);
      const tensor = await extract(batch, { pooling: "cls", normalize: true });
      const [rows, dims] = tensor.dims;
      if (rows !== batch.length || dims !== this.dimensions) {
        throw new Error(`unexpected embedding shape [${tensor.dims.join(", ")}] for ${batch.length} texts`);
      }
      for (let r = 0; r < rows; r++) {
        out.push(normalise(Array.prototype.slice.call(tensor.data, r * dims, (r + 1) * dims) as number[]));
      }
    }
    return out;
  }
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] as number) * (b[i] as number);
  return s;
}

/** Brute-force cosine search. Fine for thousands of vectors; ties break on id so results are deterministic. */
export class InMemoryVectorIndex implements VectorIndex {
  private readonly records = new Map<string, { values: Float32Array; metadata: VectorRecord["metadata"] }>();

  async upsert(records: VectorRecord[]): Promise<void> {
    for (const r of records) this.records.set(r.id, { values: normalise(r.values), metadata: r.metadata });
  }

  async deleteByIds(ids: string[]): Promise<void> {
    for (const id of ids) this.records.delete(id);
  }

  async query(vector: Float32Array, topK: number, filter?: { pathPrefix?: string }) {
    const q = normalise(vector);
    const prefix = filter?.pathPrefix;
    const hits: { id: string; score: number; docId: string }[] = [];
    for (const [id, r] of this.records) {
      if (prefix && !r.metadata.path.startsWith(prefix)) continue;
      hits.push({ id, score: dot(q, r.values), docId: r.metadata.docId });
    }
    hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return hits.slice(0, Math.max(0, topK));
  }

  async idsForPath(path: string): Promise<string[]> {
    return [...this.records].filter(([, r]) => r.metadata.path === path).map(([id]) => id);
  }

  get size(): number {
    return this.records.size;
  }
}

// File layout: [u32 LE header length][JSON header, padded with spaces to a multiple of 4][float32 data].
// Header: { v: 1, keys: string[], dims: number[] }; vector i occupies dims[i] floats, in key order.
interface CacheHeader {
  v: 1;
  keys: string[];
  dims: number[];
}

/** One compact file of embeddings keyed by `${model}:${contentHash}`. Rebuildable, so a damaged file is ignored. */
export class FileEmbeddingCache implements EmbeddingCache {
  private readonly file: string;
  private entries = new Map<string, Float32Array>();
  private dirty = false;

  private constructor(file: string) {
    this.file = file;
  }

  /** Opens (or starts) the cache in `<dir>/embeddings/vectors.bin`. */
  static async open(dir: string = DEFAULT_CACHE_DIR): Promise<FileEmbeddingCache> {
    const cache = new FileEmbeddingCache(join(dir, "embeddings", "vectors.bin"));
    try {
      cache.entries = parseCache(await readFile(cache.file));
    } catch {
      // Missing or damaged: start empty; the next flush replaces it.
    }
    return cache;
  }

  get(key: string): Float32Array | undefined {
    return this.entries.get(key);
  }

  set(key: string, vector: Float32Array): void {
    this.entries.set(key, vector);
    this.dirty = true;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Drops every entry not in `keep`, so the file does not grow with text that no longer exists. */
  prune(keep: Set<string>): void {
    for (const key of [...this.entries.keys()]) {
      if (!keep.has(key)) {
        this.entries.delete(key);
        this.dirty = true;
      }
    }
  }

  /** Writes the file if anything changed (temp file then rename, so a crash never leaves a half-written cache). */
  async flush(): Promise<void> {
    if (!this.dirty) return;
    const keys = [...this.entries.keys()];
    const vectors = keys.map((k) => this.entries.get(k) as Float32Array);
    const header = JSON.stringify({ v: 1, keys, dims: vectors.map((v) => v.length) } satisfies CacheHeader);
    const headerBytes = new TextEncoder().encode(header.padEnd(Math.ceil(header.length / 4) * 4, " "));
    const floats = vectors.reduce((n, v) => n + v.length, 0);
    const buf = new ArrayBuffer(4 + headerBytes.length + floats * 4);
    new DataView(buf).setUint32(0, headerBytes.length, true);
    new Uint8Array(buf, 4, headerBytes.length).set(headerBytes);
    const data = new Float32Array(buf, 4 + headerBytes.length, floats);
    let offset = 0;
    for (const v of vectors) {
      data.set(v, offset);
      offset += v.length;
    }
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, new Uint8Array(buf));
    await rename(tmp, this.file);
    this.dirty = false;
  }
}

function parseCache(bytes: Uint8Array): Map<string, Float32Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = view.getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerLength))) as CacheHeader;
  if (header.v !== 1 || header.keys.length !== header.dims.length) throw new Error("unsupported cache file");
  const total = header.dims.reduce((n, d) => n + d, 0);
  if (4 + headerLength + total * 4 !== bytes.byteLength) throw new Error("cache file length mismatch");
  // Copy to an aligned buffer: the file's byte offset inside a Node Buffer pool is not guaranteed to be a multiple of 4.
  const data = new Float32Array(total);
  new Uint8Array(data.buffer).set(bytes.subarray(4 + headerLength));
  const entries = new Map<string, Float32Array>();
  let offset = 0;
  header.keys.forEach((key, i) => {
    const dim = header.dims[i] as number;
    entries.set(key, data.slice(offset, offset + dim));
    offset += dim;
  });
  return entries;
}
