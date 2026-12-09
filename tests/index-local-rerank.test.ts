// LocalReranker: loading, batching and failure handling with transformers.js mocked, then one test with the real
// bge-reranker-base (downloaded on first run into .cache/models, 296 MB, then cached).
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type RerankModule = typeof import("../src/store/index/local-rerank.ts");

interface FakeInputs {
  queries: string[];
  passages: string[];
  opts: Record<string, unknown>;
}

type Logits = { dims: number[]; data: ArrayLike<number | bigint> };

/**
 * Default fake logits: minus the passage length, so shorter passages win. The real model must rank the longer,
 * relevant passage first in the last test, so that test cannot pass against this fake by accident.
 */
const byShortness = (inputs: FakeInputs): Logits => ({
  dims: [inputs.passages.length, 1],
  data: Float32Array.from(inputs.passages.map((p) => -p.length)),
});

/** What the fake transformers.js records and how it answers. */
const fake = {
  tokenizerLoads: [] as unknown[][],
  modelLoads: [] as unknown[][],
  forwards: [] as FakeInputs[],
  failLoads: 0,
  logits: byShortness,
};

function mockTransformers(): void {
  vi.doMock("@huggingface/transformers", () => ({
    AutoTokenizer: {
      from_pretrained: async (...args: unknown[]) => {
        fake.tokenizerLoads.push(args);
        return (queries: string[], opts: { text_pair: string[] }) => ({ queries, passages: opts.text_pair, opts });
      },
    },
    AutoModelForSequenceClassification: {
      from_pretrained: async (...args: unknown[]) => {
        fake.modelLoads.push(args);
        if (fake.failLoads > 0) {
          fake.failLoads--;
          throw new Error("network down");
        }
        return async (inputs: FakeInputs) => {
          fake.forwards.push(inputs);
          return { logits: fake.logits(inputs) };
        };
      },
    },
  }));
}

describe("LocalReranker with transformers.js mocked", () => {
  let mod: RerankModule;
  let root: string;

  beforeEach(async () => {
    vi.resetModules();
    mockTransformers();
    mod = await import("../src/store/index/local-rerank.ts");
    root = await mkdtemp(join(tmpdir(), "commonplace-rerank-"));
    fake.tokenizerLoads.length = 0;
    fake.modelLoads.length = 0;
    fake.forwards.length = 0;
    fake.failLoads = 0;
    fake.logits = byShortness;
  });
  afterEach(async () => {
    vi.doUnmock("@huggingface/transformers");
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("pins the model to a full commit sha, loads the q8 weights and caches them in the models folder", async () => {
    expect(mod.LOCAL_RERANK_REVISION).toMatch(/^[0-9a-f]{40}$/);
    const modelDir = join(root, "cache", "models");
    await new mod.LocalReranker({ modelDir }).rerank("q", ["a"]);
    const common = { revision: mod.LOCAL_RERANK_REVISION, cache_dir: modelDir };
    expect(fake.tokenizerLoads).toEqual([[mod.LOCAL_RERANK_MODEL, common]]);
    expect(fake.modelLoads).toEqual([[mod.LOCAL_RERANK_MODEL, { ...common, dtype: "q8" }]]);
  });

  it("creates the model folder, and a missing cache folder above it, owner-only", async () => {
    const modelDir = join(root, "cache", "models");
    await new mod.LocalReranker({ modelDir }).ready();
    expect((await stat(join(root, "cache"))).mode & 0o777).toBe(0o700);
    expect((await stat(modelDir)).mode & 0o777).toBe(0o700);
  });

  it("defaults to the models folder of the shared user cache", async () => {
    vi.stubEnv("MCP_COMMONPLACE_CACHE", join(root, "user-cache"));
    await new mod.LocalReranker().ready();
    expect(fake.modelLoads[0]![1]).toMatchObject({ cache_dir: join(root, "user-cache", "models") });
  });

  it("pairs the query with every text, in batches, and returns one score per text in order", async () => {
    const reranker = new mod.LocalReranker({ modelDir: root, batchSize: 2 });
    const texts = ["a", "bbb", "cc", "dddd", "e"];
    expect(await reranker.rerank("launch?", texts)).toEqual([-1, -3, -2, -4, -1]);
    expect(fake.forwards.map((f) => f.passages)).toEqual([["a", "bbb"], ["cc", "dddd"], ["e"]]);
    expect(fake.forwards.every((f) => f.queries.every((q) => q === "launch?") && f.queries.length === f.passages.length)).toBe(true);
    expect(fake.forwards[0]!.opts).toMatchObject({ padding: true, truncation: true });
  });

  it("returns nothing for no texts without loading the model", async () => {
    expect(await new mod.LocalReranker({ modelDir: root }).rerank("q", [])).toEqual([]);
    expect(fake.modelLoads).toEqual([]);
  });

  it("loads once for many calls, including ready()", async () => {
    const reranker = new mod.LocalReranker({ modelDir: root });
    await reranker.ready();
    await reranker.rerank("q", ["a"]);
    await reranker.rerank("q", ["b"]);
    expect(fake.modelLoads).toHaveLength(1);
    expect(fake.tokenizerLoads).toHaveLength(1);
  });

  it("does not cache a failed load: the next call tries again", async () => {
    fake.failLoads = 1;
    const reranker = new mod.LocalReranker({ modelDir: root });
    await expect(reranker.ready()).rejects.toThrow("network down");
    expect(await reranker.rerank("q", ["ab"])).toEqual([-2]);
    expect(fake.modelLoads).toHaveLength(2);
  });

  it("rejects output of the wrong shape or with a non-finite score", async () => {
    const reranker = new mod.LocalReranker({ modelDir: root });
    fake.logits = (i) => ({ dims: [i.passages.length, 2], data: new Float32Array(i.passages.length * 2) });
    await expect(reranker.rerank("q", ["a", "b"])).rejects.toThrow(/unexpected reranker output shape \[2, 2\] for 2 pairs/);
    fake.logits = () => ({ dims: [1, 1], data: [0] });
    await expect(reranker.rerank("q", ["a", "b"])).rejects.toThrow(/shape \[1, 1\] for 2 pairs/);
    fake.logits = (i) => ({ dims: [i.passages.length, 1], data: [0, Number.NaN] });
    await expect(reranker.rerank("q", ["a", "b"])).rejects.toThrow(/non-finite score for pair 1/);
  });

  it("explains a missing transformers.js package", async () => {
    vi.resetModules();
    vi.doMock("@huggingface/transformers", () => {
      throw new Error("Cannot find package");
    });
    const fresh: RerankModule = await import("../src/store/index/local-rerank.ts");
    await expect(new fresh.LocalReranker({ modelDir: root }).rerank("q", ["a"])).rejects.toThrow(
      /needs the optional package @huggingface\/transformers/,
    );
  });
});

// The one test that uses the real model. It always runs; the first run downloads it.
describe("LocalReranker (real bge-reranker-base, int8-quantised)", () => {
  let mod: RerankModule;
  let cacheDir: string;

  beforeAll(async () => {
    vi.doUnmock("@huggingface/transformers");
    vi.resetModules();
    mod = await import("../src/store/index/local-rerank.ts");
    cacheDir = (await import("../src/store/index/local.ts")).DEFAULT_CACHE_DIR;
  });

  it("puts the launch fact above an unrelated one for a launch question", async () => {
    const reranker = new mod.LocalReranker({ modelDir: join(cacheDir, "models") });
    const [launch, tea] = await reranker.rerank("when does the app launch?", ["Snoozly launches in March 2027", "Alex prefers tea"]);
    expect(Number.isFinite(launch)).toBe(true);
    expect(Number.isFinite(tea)).toBe(true);
    expect(launch!).toBeGreaterThan(tea!);
    // The pinned quantised weights really were used (and are now cached).
    const weights = join(cacheDir, "models", mod.LOCAL_RERANK_MODEL, mod.LOCAL_RERANK_REVISION, "onnx", "model_quantized.onnx");
    expect((await stat(weights)).size).toBeGreaterThan(250_000_000);
  }, 600_000);
});
