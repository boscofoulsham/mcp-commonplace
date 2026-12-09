// Shared fakes for the index tests: a deterministic embedder, docs, and small fakes of the Cloudflare bindings.
import type { EmbedKind, Embedder, RetrievalDoc } from "../src/core/types.ts";
import type { AiLike, KvLike, VectorizeLike } from "../src/store/index/workers-ai.ts";
import { normalise } from "../src/store/index/text.ts";

/** Bag-of-words hashing embedder: texts sharing words are close. Records every call. */
export class FakeEmbedder implements Embedder {
  readonly model = "fake-bow";
  readonly dimensions = 32;
  calls: { texts: string[]; kind: EmbedKind }[] = [];

  async embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]> {
    this.calls.push({ texts, kind });
    return texts.map((t) => {
      const v = new Float32Array(this.dimensions);
      for (const w of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        let h = 0;
        for (const c of w) h = (h * 31 + c.charCodeAt(0)) >>> 0;
        v[h % this.dimensions] = (v[h % this.dimensions] as number) + 1;
      }
      return normalise(v);
    });
  }

  get embeddedTexts(): string[] {
    return this.calls.flatMap((c) => c.texts);
  }
}

export function makeDoc(path: string, lineId: string, text: string, extra: Partial<RetrievalDoc> = {}): RetrievalDoc {
  return {
    id: `${path}#${lineId}`,
    path,
    line: 5,
    lineId,
    text,
    tag: "stated",
    stale: false,
    version: "v1",
    fileName: "Snoozly",
    aliases: [],
    description: "",
    fileLevel: false,
    ...extra,
  };
}

/**
 * Fake Workers AI: embeddings come from a FakeEmbedder; reranker scores by shared words. `failOn` fails any
 * embeddings call with a text containing that marker (a file that always fails); `failWith` fails every call.
 */
export function fakeAi(opts: { failWith?: Error; failOn?: string; dims?: number } = {}) {
  const embedder = new FakeEmbedder();
  const calls: { model: string; inputs: Record<string, unknown> }[] = [];
  const ai: AiLike = {
    async run(model, inputs) {
      calls.push({ model, inputs });
      if (opts.failWith) throw opts.failWith;
      const marker = opts.failOn;
      if (marker && Array.isArray(inputs.text) && inputs.text.some((t) => String(t).includes(marker))) {
        throw new Error(`model rejected input containing ${marker}`);
      }
      if (model.includes("reranker")) {
        const query = new Set(String(inputs.query).toLowerCase().match(/[a-z0-9]+/g));
        const contexts = inputs.contexts as { text: string }[];
        // Deliberately reversed order, to prove the adapter places scores by id.
        return {
          response: contexts
            .map((c, id) => ({ id, score: (c.text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => query.has(w)).length }))
            .reverse(),
        };
      }
      const vectors = await embedder.embed(inputs.text as string[], "passage");
      const dims = opts.dims ?? 384;
      return {
        shape: [vectors.length, dims],
        data: vectors.map((v) => Array.from({ length: dims }, (_, i) => v[i % v.length] as number)),
        pooling: inputs.pooling,
      };
    },
  };
  return { ai, calls };
}

export function fakeKv(): KvLike & { store: Map<string, { value: string; metadata?: unknown }>; ops: string[]; ttls: Map<string, number> } {
  const store = new Map<string, { value: string; metadata?: unknown }>();
  const ops: string[] = [];
  const ttls = new Map<string, number>();
  return {
    store,
    ops,
    ttls,
    async get(key) {
      ops.push(`get ${key}`);
      return store.get(key)?.value ?? null;
    },
    async put(key, value, options) {
      ops.push(`put ${key}`);
      store.set(key, { value, metadata: options?.metadata });
      if (options?.expirationTtl !== undefined) ttls.set(key, options.expirationTtl);
    },
    async delete(key) {
      ops.push(`delete ${key}`);
      store.delete(key);
    },
    async list({ prefix, cursor }) {
      ops.push(`list ${prefix}`);
      const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + 2); // tiny pages to exercise the cursor loop
      const done = start + 2 >= names.length;
      return {
        keys: page.map((name) => ({ name, metadata: store.get(name)?.metadata })),
        list_complete: done,
        cursor: done ? undefined : String(start + 2),
      };
    },
  };
}

export interface FakeVectorize extends VectorizeLike {
  rows: Map<string, { values: Float32Array; metadata: Record<string, string> }>;
  upsertCalls: number[];
  lastQuery?: { topK: number };
}

export function fakeVectorize(opts: { failUpsert?: boolean } = {}): FakeVectorize {
  const rows = new Map<string, { values: Float32Array; metadata: Record<string, string> }>();
  const fake: FakeVectorize = {
    rows,
    upsertCalls: [],
    async upsert(vectors) {
      if (opts.failUpsert) throw new Error("vectorize down");
      fake.upsertCalls.push(vectors.length);
      for (const v of vectors) {
        if (new TextEncoder().encode(v.id).length > 64) throw new Error(`id too long: ${v.id}`);
        rows.set(v.id, { values: v.values, metadata: v.metadata });
      }
    },
    async deleteByIds(ids) {
      for (const id of ids) rows.delete(id);
    },
    async query(vector, options) {
      fake.lastQuery = { topK: options.topK };
      if (options.topK > 50) throw new Error("topK above 50 with metadata");
      const scored = [...rows].map(([id, r]) => ({
        id,
        score: r.values.reduce((s, x, i) => s + x * (vector[i] ?? 0), 0),
        metadata: r.metadata as Record<string, unknown>,
      }));
      scored.sort((a, b) => b.score - a.score);
      return { matches: scored.slice(0, options.topK) };
    },
  };
  return fake;
}
