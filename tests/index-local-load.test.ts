// LocalEmbedder's model loading, with transformers.js mocked: the pinned revision, the cache folder and its mode.
// The real model is exercised in index-local.test.ts.
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pipelineCalls: unknown[][] = [];
const tfEnv: { cacheDir?: string } = {};

vi.mock("@huggingface/transformers", () => ({
  env: tfEnv,
  pipeline: async (...args: unknown[]) => {
    pipelineCalls.push(args);
    return async (texts: string[]) => ({ data: new Float32Array(texts.length * 384).fill(1), dims: [texts.length, 384] });
  },
}));

const { LOCAL_MODEL, LOCAL_MODEL_REVISION, LocalEmbedder, defaultCacheDir } = await import("../src/store/index/local.ts");

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "commonplace-load-"));
  pipelineCalls.length = 0;
  delete tfEnv.cacheDir;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("LocalEmbedder loading", () => {
  it("pins the model to a full commit sha and loads the q8 weights", async () => {
    expect(LOCAL_MODEL_REVISION).toMatch(/^[0-9a-f]{40}$/);
    const modelDir = join(root, "cache", "models");
    await new LocalEmbedder({ modelDir }).embed(["Snoozly launches in March"], "passage");
    expect(pipelineCalls).toEqual([["feature-extraction", LOCAL_MODEL, { dtype: "q8", revision: LOCAL_MODEL_REVISION }]]);
    expect(tfEnv.cacheDir).toBe(modelDir);
  });

  it("creates the model folder, and a missing cache folder above it, owner-only", async () => {
    const modelDir = join(root, "cache", "models");
    await new LocalEmbedder({ modelDir }).embed(["x"], "passage");
    expect((await stat(join(root, "cache"))).mode & 0o777).toBe(0o700);
    expect((await stat(modelDir)).mode & 0o777).toBe(0o700);
  });

  it("defaults to the models folder of the shared user cache", async () => {
    vi.stubEnv("MCP_COMMONPLACE_CACHE", join(root, "user-cache"));
    await new LocalEmbedder().embed(["x"], "passage");
    expect(tfEnv.cacheDir).toBe(join(defaultCacheDir(), "models"));
    expect(tfEnv.cacheDir).toBe(join(root, "user-cache", "models"));
  });

  it("loads the model once for many calls", async () => {
    const embedder = new LocalEmbedder({ modelDir: join(root, "m") });
    await embedder.embed(["a"], "passage");
    await embedder.embed(["b"], "query");
    expect(pipelineCalls).toHaveLength(1);
  });
});
