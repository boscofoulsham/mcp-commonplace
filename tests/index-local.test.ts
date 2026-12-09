import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_CACHE_DIR, FileEmbeddingCache, InMemoryVectorIndex, LocalEmbedder } from "../src/store/index/local.ts";
import type { VectorRecord } from "../src/core/types.ts";

function rec(id: string, values: number[], path = "areas/a.md"): VectorRecord {
  return { id, values: Float32Array.from(values), metadata: { path, docId: `${path}#${id}`, version: "v", contentHash: "h" } };
}

describe("InMemoryVectorIndex", () => {
  it("orders by cosine similarity, best first", async () => {
    const index = new InMemoryVectorIndex();
    await index.upsert([rec("far", [0, 1]), rec("near", [1, 0.1]), rec("mid", [1, 1])]);
    const hits = await index.query(Float32Array.from([1, 0]), 3);
    expect(hits.map((h) => h.id)).toEqual(["near", "mid", "far"]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(hits[0]!.docId).toBe("areas/a.md#near");
  });

  it("breaks ties on id so results are deterministic", async () => {
    const index = new InMemoryVectorIndex();
    await index.upsert([rec("b", [1, 0]), rec("c", [1, 0]), rec("a", [1, 0])]);
    expect((await index.query(Float32Array.from([1, 0]), 10)).map((h) => h.id)).toEqual(["a", "b", "c"]);
  });

  it("respects topK, including zero, and the path prefix filter", async () => {
    const index = new InMemoryVectorIndex();
    await index.upsert([rec("a", [1, 0], "areas/a.md"), rec("p", [1, 0], "people/p.md")]);
    expect(await index.query(Float32Array.from([1, 0]), 0)).toEqual([]);
    expect((await index.query(Float32Array.from([1, 0]), 1)).length).toBe(1);
    expect((await index.query(Float32Array.from([1, 0]), 5, { pathPrefix: "people/" })).map((h) => h.id)).toEqual(["p"]);
  });

  it("scores by cosine even for unnormalised input, upserts replace, deletes remove", async () => {
    const index = new InMemoryVectorIndex();
    await index.upsert([rec("a", [10, 0])]);
    expect((await index.query(Float32Array.from([3, 0]), 1))[0]!.score).toBeCloseTo(1);
    await index.upsert([rec("a", [0, 5])]);
    expect(index.size).toBe(1);
    expect((await index.query(Float32Array.from([1, 0]), 1))[0]!.score).toBeCloseTo(0);
    await index.deleteByIds(["a", "missing"]);
    expect(index.size).toBe(0);
  });

  it("lists ids for one path only", async () => {
    const index = new InMemoryVectorIndex();
    await index.upsert([rec("a", [1, 0], "areas/a.md"), rec("b", [1, 0], "areas/b.md")]);
    expect(await index.idsForPath("areas/a.md")).toEqual(["a"]);
    expect(await index.idsForPath("areas/none.md")).toEqual([]);
  });
});

describe("FileEmbeddingCache", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "commonplace-cache-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("round-trips vectors of different sizes through one file", async () => {
    const cache = await FileEmbeddingCache.open(dir);
    expect(cache.size).toBe(0);
    cache.set("m:a", Float32Array.from([0.5, -1.25, 3]));
    cache.set("m:b", Float32Array.from([7]));
    await cache.flush();
    const reopened = await FileEmbeddingCache.open(dir);
    expect(Array.from(reopened.get("m:a")!)).toEqual([0.5, -1.25, 3]);
    expect(Array.from(reopened.get("m:b")!)).toEqual([7]);
    expect(reopened.get("m:zzz")).toBeUndefined();
    expect(await readFile(join(dir, "embeddings", "vectors.bin"))).toBeInstanceOf(Buffer);
  });

  it("prunes entries and does not rewrite an unchanged cache", async () => {
    const cache = await FileEmbeddingCache.open(dir);
    cache.prune(new Set(["m:a"]));
    await cache.flush();
    const reopened = await FileEmbeddingCache.open(dir);
    expect(reopened.size).toBe(1);
    expect(reopened.get("m:b")).toBeUndefined();
    const file = join(dir, "embeddings", "vectors.bin");
    const before = await readFile(file);
    await reopened.flush();
    expect((await readFile(file)).equals(before)).toBe(true);
  });

  it.each([
    ["garbage bytes", Buffer.from("not a cache file at all")],
    ["an empty file", Buffer.alloc(0)],
    ["a truncated file", Buffer.from([40, 0, 0, 0, 123])],
  ])("starts empty when the file is %s", async (_name, bytes) => {
    const bad = await mkdtemp(join(tmpdir(), "commonplace-cache-bad-"));
    try {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(bad, "embeddings"), { recursive: true });
      await writeFile(join(bad, "embeddings", "vectors.bin"), bytes);
      const cache = await FileEmbeddingCache.open(bad);
      expect(cache.size).toBe(0);
      cache.set("k", Float32Array.from([1]));
      await cache.flush();
      expect((await FileEmbeddingCache.open(bad)).get("k")).toBeDefined();
    } finally {
      await rm(bad, { recursive: true, force: true });
    }
  });

  it("defaults to the repo's .cache directory", () => {
    expect(DEFAULT_CACHE_DIR.endsWith(".cache")).toBe(true);
  });
});

// The one test that uses the real model (downloaded on first run into .cache/models, then cached).
describe("LocalEmbedder (real bge-small-en-v1.5)", () => {
  const embedder = new LocalEmbedder({ modelDir: join(DEFAULT_CACHE_DIR, "models") });

  it("returns unit 384-dimension vectors and ranks the relevant passage first", async () => {
    const [query] = await embedder.embed(["When does the app launch?"], "query");
    const [launch, tea] = await embedder.embed(["Snoozly launches in March 2027", "Alex prefers tea"], "passage");
    expect(embedder.dimensions).toBe(384);
    for (const v of [query!, launch!, tea!]) {
      expect(v.length).toBe(384);
      expect(Math.hypot(...v)).toBeCloseTo(1, 4);
    }
    const sim = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * (b[i] as number), 0);
    expect(sim(query!, launch!)).toBeGreaterThan(sim(query!, tea!));
  }, 300_000);

  it("embeds in batches, preserves order and handles empty input", async () => {
    expect(await embedder.embed([], "passage")).toEqual([]);
    const small = new LocalEmbedder({ modelDir: join(DEFAULT_CACHE_DIR, "models"), batchSize: 2 });
    const texts = ["alpha one", "beta two", "gamma three", "alpha one"];
    const out = await small.embed(texts, "passage");
    expect(out).toHaveLength(4);
    // Padding inside a batch shifts the quantised model's output slightly, so compare by similarity, not equality.
    const sim = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * (b[i] as number), 0);
    expect(sim(out[0]!, out[3]!)).toBeGreaterThan(0.99);
    expect(sim(out[0]!, out[3]!)).toBeGreaterThan(sim(out[0]!, out[1]!));
  }, 300_000);
});
