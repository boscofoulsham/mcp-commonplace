import { describe, expect, it } from "vitest";
import {
  KvPathManifest,
  VectorizeVectorIndex,
  WorkersAiEmbedder,
  WORKERS_AI_EMBED_BATCH,
  WorkersAiReranker,
  idsSignature,
} from "../src/store/index/workers-ai.ts";
import { contentHash, QUERY_INSTRUCTION } from "../src/store/index/text.ts";
import type { VectorRecord } from "../src/core/types.ts";
import { fakeAi, fakeKv, fakeVectorize } from "./index-fakes.ts";

describe("WorkersAiEmbedder", () => {
  it("asks for CLS pooling and returns normalised 384-dimension vectors", async () => {
    const { ai, calls } = fakeAi();
    const out = await new WorkersAiEmbedder(ai).embed(["one", "two"], "passage");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe("@cf/baai/bge-small-en-v1.5");
    expect(calls[0]!.inputs).toEqual({ text: ["one", "two"], pooling: "cls" });
    expect(out).toHaveLength(2);
    expect(out[0]!.length).toBe(384);
    expect(Math.hypot(...out[0]!)).toBeCloseTo(1, 5);
  });

  it("adds the query instruction for queries only", async () => {
    const { ai, calls } = fakeAi();
    await new WorkersAiEmbedder(ai).embed(["when?"], "query");
    expect(calls[0]!.inputs.text).toEqual([`${QUERY_INSTRUCTION}when?`]);
  });

  it("splits into batches of at most 100 texts (the model's documented maximum), keeping order", async () => {
    expect(WORKERS_AI_EMBED_BATCH).toBe(100);
    const { ai, calls } = fakeAi();
    const texts = Array.from({ length: 250 }, (_, i) => `text ${i}`);
    const out = await new WorkersAiEmbedder(ai).embed(texts, "passage");
    expect(calls.map((c) => (c.inputs.text as string[]).length)).toEqual([100, 100, 50]);
    expect(out).toHaveLength(250);
  });

  it("makes no call for no texts", async () => {
    const { ai, calls } = fakeAi();
    expect(await new WorkersAiEmbedder(ai).embed([], "passage")).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("throws when the AI call fails or returns the wrong shape", async () => {
    await expect(new WorkersAiEmbedder(fakeAi({ failWith: new Error("quota") }).ai).embed(["a"], "passage")).rejects.toThrow("quota");
    await expect(new WorkersAiEmbedder(fakeAi({ dims: 10 }).ai).embed(["a"], "passage")).rejects.toThrow("384 dimensions");
    const empty = { run: async () => ({}) };
    await expect(new WorkersAiEmbedder(empty).embed(["a"], "passage")).rejects.toThrow("expected 1 vectors, got none");
    const short = { run: async () => ({ data: [] }) };
    await expect(new WorkersAiEmbedder(short).embed(["a"], "passage")).rejects.toThrow("got 0");
    const nil = { run: async () => null };
    await expect(new WorkersAiEmbedder(nil).embed(["a"], "passage")).rejects.toThrow("got none");
  });
});

describe("WorkersAiReranker", () => {
  it("returns one score per text in input order even when the response is reordered", async () => {
    const { ai, calls } = fakeAi();
    const scores = await new WorkersAiReranker(ai).rerank("launch date", ["tea time", "launch date is soon", "date"]);
    expect(calls[0]!.model).toBe("@cf/baai/bge-reranker-base");
    expect(calls[0]!.inputs).toEqual({ query: "launch date", contexts: [{ text: "tea time" }, { text: "launch date is soon" }, { text: "date" }] });
    expect(scores).toEqual([0, 2, 1]);
  });

  it("skips the call for no texts", async () => {
    const { ai, calls } = fakeAi();
    expect(await new WorkersAiReranker(ai).rerank("q", [])).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("throws on failure or an incomplete response", async () => {
    await expect(new WorkersAiReranker(fakeAi({ failWith: new Error("busy") }).ai).rerank("q", ["a"])).rejects.toThrow("busy");
    const partial = { run: async () => ({ response: [{ id: 0, score: 1 }] }) };
    await expect(new WorkersAiReranker(partial).rerank("q", ["a", "b"])).rejects.toThrow("did not score every text");
    const none = { run: async () => null };
    await expect(new WorkersAiReranker(none).rerank("q", ["a"])).rejects.toThrow("did not score");
  });
});

describe("KvPathManifest", () => {
  it("stores ids with a signature, lists all signatures across pages, and deletes on empty", async () => {
    const kv = fakeKv();
    const manifest = new KvPathManifest(kv);
    await manifest.set("areas/a.md", ["x@1", "y@2"]);
    await manifest.set("areas/b.md", ["z@3"]);
    await manifest.set("areas/c.md", ["w@4"]);
    expect(await manifest.get("areas/a.md")).toEqual(["x@1", "y@2"]);
    expect(await manifest.get("areas/none.md")).toEqual([]);
    const sigs = await manifest.signatures();
    expect([...sigs.keys()]).toEqual(["areas/a.md", "areas/b.md", "areas/c.md"]);
    expect(sigs.get("areas/a.md")).toBe(await idsSignature(["y@2", "x@1"]));
    await manifest.set("areas/b.md", []);
    expect(kv.store.has("idx:areas/b.md")).toBe(false);
  });

  it("tolerates a corrupt value", async () => {
    const kv = fakeKv();
    kv.store.set("idx:areas/a.md", { value: '{"not":"a list"}' });
    expect(await new KvPathManifest(kv).get("areas/a.md")).toEqual([]);
    expect((await new KvPathManifest(kv).signatures()).get("areas/a.md")).toBe("");
  });
});

describe("VectorizeVectorIndex", () => {
  const long = "projects/snoozly/areas/very-long-area-name.md#L1a2b3c4d@0123456789ab";
  function rec(id: string, values: number[], path: string): VectorRecord {
    return { id, values: Float32Array.from(values), metadata: { path, docId: id.split("@")[0]!, version: "v1", contentHash: "h" } };
  }

  it("hashes long ids to at most 64 bytes and keeps the full id in metadata", async () => {
    const vectorize = fakeVectorize();
    const index = new VectorizeVectorIndex(vectorize, new KvPathManifest(fakeKv()));
    await index.upsert([rec(long, [1, 0], "projects/snoozly/areas/very-long-area-name.md")]);
    const [id, row] = [...vectorize.rows][0]!;
    expect(id).toBe((await contentHash(long)).slice(0, 32));
    expect(row.metadata).toMatchObject({ id: long, docId: long.split("@")[0], path: "projects/snoozly/areas/very-long-area-name.md", version: "v1", contentHash: "h" });
  });

  it("queries with metadata, caps topK at 50, and maps matches back to full ids", async () => {
    const vectorize = fakeVectorize();
    const index = new VectorizeVectorIndex(vectorize, new KvPathManifest(fakeKv()));
    await index.upsert([rec("areas/a.md#L1@aa", [1, 0], "areas/a.md"), rec("areas/b.md#L2@bb", [0, 1], "areas/b.md")]);
    const hits = await index.query(Float32Array.from([1, 0]), 500);
    expect(vectorize.lastQuery!.topK).toBe(50);
    expect(hits).toEqual([
      { id: "areas/a.md#L1@aa", score: 1, docId: "areas/a.md#L1" },
      { id: "areas/b.md#L2@bb", score: 0, docId: "areas/b.md#L2" },
    ]);
    expect(await index.query(Float32Array.from([1, 0]), 0)).toEqual([]);
  });

  it("filters by path prefix and skips matches without usable metadata", async () => {
    const vectorize = fakeVectorize();
    const index = new VectorizeVectorIndex(vectorize, new KvPathManifest(fakeKv()));
    await index.upsert([rec("areas/a.md#L1@aa", [1, 0], "areas/a.md"), rec("people/p.md#L2@bb", [1, 0], "people/p.md")]);
    vectorize.rows.set("orphan", { values: Float32Array.from([1, 0]), metadata: { path: "areas/x.md" } });
    expect((await index.query(Float32Array.from([1, 0]), 10, { pathPrefix: "people/" })).map((h) => h.id)).toEqual(["people/p.md#L2@bb"]);
    expect(await index.query(Float32Array.from([1, 0]), 10)).toHaveLength(2);
  });

  it("splits large upserts into chunks", async () => {
    const vectorize = fakeVectorize();
    const index = new VectorizeVectorIndex(vectorize, new KvPathManifest(fakeKv()));
    const many = Array.from({ length: 1100 }, (_, i) => rec(`areas/a.md#L${i}@aa`, [1, 0], "areas/a.md"));
    await index.upsert(many);
    expect(vectorize.upsertCalls).toEqual([500, 500, 100]);
  });

  it("tracks ids per path in the manifest across upsert and delete", async () => {
    const vectorize = fakeVectorize();
    const kv = fakeKv();
    const index = new VectorizeVectorIndex(vectorize, new KvPathManifest(kv));
    await index.upsert([rec("areas/a.md#L1@aa", [1, 0], "areas/a.md"), rec("areas/a.md#L2@bb", [1, 0], "areas/a.md"), rec("areas/b.md#L3@cc", [1, 0], "areas/b.md")]);
    expect((await index.idsForPath("areas/a.md")).sort()).toEqual(["areas/a.md#L1@aa", "areas/a.md#L2@bb"]);

    await index.deleteByIds(["areas/a.md#L1@aa"]);
    expect(vectorize.rows.size).toBe(2);
    // A fresh instance (a later request) sees the same thing through the manifest.
    const later = new VectorizeVectorIndex(vectorize, new KvPathManifest(kv));
    expect(await later.idsForPath("areas/a.md")).toEqual(["areas/a.md#L2@bb"]);

    await later.deleteByIds(["areas/a.md#L2@bb"]);
    expect(kv.store.has("idx:areas/a.md")).toBe(false);
    expect(await later.idsForPath("areas/b.md")).toEqual(["areas/b.md#L3@cc"]);
    await later.deleteByIds([]);
  });

  it("deletes vectors before dropping them from the manifest, and keeps them listed as unsure if the delete fails", async () => {
    const vectorize = fakeVectorize();
    const kv = fakeKv();
    const index = new VectorizeVectorIndex(vectorize, new KvPathManifest(kv));
    await index.upsert([rec("areas/a.md#L1@aa", [1, 0], "areas/a.md"), rec("areas/a.md#L2@bb", [1, 0], "areas/a.md")]);

    const failing = new VectorizeVectorIndex({ ...vectorize, deleteByIds: async () => { throw new Error("vectorize delete failed"); } }, new KvPathManifest(kv));
    await expect(failing.deleteByIds(["areas/a.md#L1@aa"])).rejects.toThrow("vectorize delete failed");
    expect(JSON.parse(kv.store.get("idx:areas/a.md")!.value)).toEqual({ ids: ["areas/a.md#L1@aa", "areas/a.md#L2@bb"], unsure: ["areas/a.md#L1@aa"] });
    expect((await new KvPathManifest(kv).signatures()).get("areas/a.md")).toBe("");
    // Neither KV nor this instance's view forgets the id, so the next sync retries the delete.
    expect((await failing.idsForPath("areas/a.md")).sort()).toEqual(["areas/a.md#L1@aa", "areas/a.md#L2@bb"]);
    expect(vectorize.rows.size).toBe(2);

    const order: string[] = [];
    const kvOrdered = { ...kv, put: async (k: string, v: string, o?: { metadata?: unknown }) => { order.push("manifest"); await kv.put(k, v, o); } };
    const ordered = new VectorizeVectorIndex(
      { ...vectorize, deleteByIds: async (ids: string[]) => { order.push("vectors"); await vectorize.deleteByIds(ids); } },
      new KvPathManifest(kvOrdered),
    );
    await ordered.deleteByIds(["areas/a.md#L1@aa"]);
    expect(order).toEqual(["vectors", "manifest"]);
    expect(await new VectorizeVectorIndex(vectorize, new KvPathManifest(kv)).idsForPath("areas/a.md")).toEqual(["areas/a.md#L2@bb"]);
  });

  it("batch() writes each changed path's manifest once at the end, and what is certain if the batch fails", async () => {
    const vectorize = fakeVectorize();
    const kv = fakeKv();
    const index = new VectorizeVectorIndex(vectorize, new KvPathManifest(kv));
    await index.upsert([rec("areas/a.md#L1@aa", [1, 0], "areas/a.md")]);
    kv.ops.length = 0;

    const result = await index.batch(async () => {
      await index.upsert([rec("areas/a.md#L2@bb", [1, 0], "areas/a.md"), rec("areas/b.md#L3@cc", [1, 0], "areas/b.md")]);
      await index.deleteByIds(["areas/a.md#L1@aa"]);
      // Inside the batch, reads see the pending state.
      expect(await index.idsForPath("areas/a.md")).toEqual(["areas/a.md#L2@bb"]);
      expect(kv.ops.filter((op) => op.startsWith("put"))).toEqual([]);
      return "done";
    });
    expect(result).toBe("done");
    expect(kv.ops.filter((op) => op.startsWith("put")).sort()).toEqual(["put idx:areas/a.md", "put idx:areas/b.md"]);
    expect(JSON.parse(kv.store.get("idx:areas/a.md")!.value)).toEqual(["areas/a.md#L2@bb"]);

    kv.ops.length = 0;
    const failing = new VectorizeVectorIndex({ ...vectorize, deleteByIds: async () => { throw new Error("vectorize delete failed"); } }, new KvPathManifest(kv));
    await expect(
      failing.batch(async () => {
        await failing.upsert([rec("areas/a.md#L4@dd", [1, 0], "areas/a.md")]);
        await failing.deleteByIds(["areas/a.md#L2@bb"]);
      }),
    ).rejects.toThrow("vectorize delete failed");
    expect(kv.ops.filter((op) => op.startsWith("put"))).toEqual(["put idx:areas/a.md"]);
    expect(await failing.idsForPath("areas/a.md")).toEqual(["areas/a.md#L2@bb", "areas/a.md#L4@dd"]);
    expect(await failing.unsureForPath("areas/a.md")).toEqual(["areas/a.md#L2@bb"]);
    expect(vectorize.rows.size).toBe(3);

    // A nested batch joins the outer one.
    kv.ops.length = 0;
    await index.batch(() => index.batch(() => index.upsert([rec("areas/c.md#L5@ee", [1, 0], "areas/c.md")])));
    expect(kv.ops.filter((op) => op.startsWith("put"))).toEqual(["put idx:areas/c.md"]);
  });

  it("does not claim ids in the manifest when the Vectorize write fails", async () => {
    const kv = fakeKv();
    const index = new VectorizeVectorIndex(fakeVectorize({ failUpsert: true }), new KvPathManifest(kv));
    await expect(index.upsert([rec("areas/a.md#L1@aa", [1, 0], "areas/a.md")])).rejects.toThrow("vectorize down");
    expect(JSON.parse(kv.store.get("idx:areas/a.md")!.value)).toEqual({ ids: [], unsure: ["areas/a.md#L1@aa"] });
  });

  it("surfaces query errors", async () => {
    const vectorize = fakeVectorize();
    vectorize.query = async () => {
      throw new Error("index not found");
    };
    await expect(new VectorizeVectorIndex(vectorize, new KvPathManifest(fakeKv())).query(Float32Array.from([1]), 3)).rejects.toThrow("index not found");
  });
});
