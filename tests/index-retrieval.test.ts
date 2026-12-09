import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryStore } from "../src/store/memory.ts";
import { HEAD_KEY, RECONCILE_MAX_PATHS, reconcile, resetReconcileState, retrievalDepsFromEnv } from "../src/worker/retrieval.ts";
import { KvPathManifest, VectorizeVectorIndex, WorkersAiEmbedder } from "../src/store/index/workers-ai.ts";
import { fakeAi, fakeKv, fakeVectorize } from "./index-fakes.ts";

const FILE = (name: string, fact: string) =>
  `---\nname: ${name}\ndescription: ${name} notes.\naliases: []\nsources: [t]\nupdated: 2026-12-01\n---\n- [stated] ${fact} <!-- by:t at:2026-12-01 -->\n`;

function makeEnv(aiOpts: Parameters<typeof fakeAi>[0] = {}) {
  const ai = fakeAi(aiOpts);
  const vectorize = fakeVectorize();
  const kv = fakeKv();
  const env = { AI: ai.ai, VECTORIZE: vectorize, OAUTH_KV: kv } as unknown as Env;
  return { env, ai, vectorize, kv };
}

function makeCtx() {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (p: Promise<unknown>) => void pending.push(p) }, settle: () => Promise.all(pending.splice(0)) };
}

async function seededStore(n: number) {
  const store = new InMemoryStore();
  await store.seed(Object.fromEntries(Array.from({ length: n }, (_, i) => [`areas/a${i}.md`, FILE(`a${i}`, `Fact number ${i}.`)])));
  return store;
}

beforeEach(() => resetReconcileState());
afterEach(() => vi.restoreAllMocks());

describe("retrievalDepsFromEnv", () => {
  it("is undefined without the AI or Vectorize binding (lexical only)", async () => {
    const { env } = makeEnv();
    const store = new InMemoryStore();
    expect(retrievalDepsFromEnv({ ...env, AI: undefined } as Env, store)).toBeUndefined();
    expect(retrievalDepsFromEnv({ ...env, VECTORIZE: undefined } as Env, store)).toBeUndefined();
    expect(retrievalDepsFromEnv({} as Env, store)).toBeUndefined();
  });

  it("returns embedder, index, reranker and onWrite when both bindings exist", () => {
    const deps = retrievalDepsFromEnv(makeEnv().env, new InMemoryStore());
    expect(deps?.embedder?.model).toBe("@cf/baai/bge-small-en-v1.5");
    expect(deps?.reranker?.model).toBe("@cf/baai/bge-reranker-base");
    expect(deps?.index).toBeDefined();
    expect(deps?.onWrite).toBeTypeOf("function");
  });

  it("onWrite without a context indexes before returning, and a delete removes the vectors", async () => {
    const { env, vectorize } = makeEnv();
    const deps = retrievalDepsFromEnv(env, new InMemoryStore())!;
    await deps.onWrite!({ path: "areas/a.md", content: FILE("a", "Launch is in March."), version: "v1" });
    expect(vectorize.rows.size).toBeGreaterThan(0);
    await deps.onWrite!({ path: "areas/a.md", content: null, version: null });
    expect(vectorize.rows.size).toBe(0);
  });

  it("onWrite with a context returns at once and finishes in waitUntil", async () => {
    const { env, vectorize } = makeEnv();
    const { ctx, settle } = makeCtx();
    const deps = retrievalDepsFromEnv(env, new InMemoryStore(), ctx)!;
    await deps.onWrite!({ path: "areas/a.md", content: FILE("a", "Launch is in March."), version: "v1" });
    await settle();
    expect(vectorize.rows.size).toBeGreaterThan(0);
  });

  it("logs a failed background update instead of failing the write", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = makeEnv({ failWith: new Error("ai down") });
    const { ctx, settle } = makeCtx();
    const deps = retrievalDepsFromEnv(env, new InMemoryStore(), ctx)!;
    await expect(deps.onWrite!({ path: "areas/a.md", content: FILE("a", "x."), version: "v1" })).resolves.toBeUndefined();
    await settle();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("index update failed: ai down"));
  });

  it("without a context a failed update rejects, for the caller to log", async () => {
    const deps = retrievalDepsFromEnv(makeEnv({ failWith: new Error("ai down") }).env, new InMemoryStore())!;
    await expect(deps.onWrite!({ path: "areas/a.md", content: FILE("a", "x."), version: "v1" })).rejects.toThrow("ai down");
  });
});

describe("self-heal", () => {
  it("a search schedules one reconcile that indexes a bounded batch, then finishes on later searches", async () => {
    const { env, vectorize, kv } = makeEnv();
    const store = await seededStore(RECONCILE_MAX_PATHS + 3);
    const { ctx, settle } = makeCtx();
    const deps = retrievalDepsFromEnv(env, store, ctx)!;

    await deps.index!.query(Float32Array.from(new Array(384).fill(0.1)), 5);
    await deps.index!.query(Float32Array.from(new Array(384).fill(0.1)), 5); // throttled: still one reconcile
    await settle();
    expect(kv.store.has(HEAD_KEY)).toBe(false);
    expect([...kv.store.keys()].filter((k) => k.startsWith("idx:"))).toHaveLength(RECONCILE_MAX_PATHS);

    resetReconcileState(); // pretend a minute has passed
    await deps.index!.query(Float32Array.from(new Array(384).fill(0.1)), 5);
    await settle();
    expect([...kv.store.keys()].filter((k) => k.startsWith("idx:"))).toHaveLength(RECONCILE_MAX_PATHS + 3);
    expect(kv.store.get(HEAD_KEY)?.value).toBe((await store.snapshot()).head);
    expect(vectorize.rows.size).toBeGreaterThanOrEqual(RECONCILE_MAX_PATHS + 3);
  });

  it("does not schedule anything without an execution context", async () => {
    const { env, kv } = makeEnv();
    const deps = retrievalDepsFromEnv(env, await seededStore(2))!;
    await deps.index!.query(Float32Array.from(new Array(384).fill(0.1)), 5);
    expect(kv.ops).toEqual([]);
  });

  it("logs a failed reconcile and allows a later one", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = makeEnv({ failWith: new Error("ai down") });
    const { ctx, settle } = makeCtx();
    const deps = retrievalDepsFromEnv(env, await seededStore(1), ctx)!;
    await deps.index!.query(Float32Array.from(new Array(384).fill(0.1)), 5);
    await settle();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("index reconcile failed: ai down"));
  });

  function parts() {
    const ai = fakeAi();
    const vectorize = fakeVectorize();
    const kv = fakeKv();
    const manifest = new KvPathManifest(kv);
    const embedder = new WorkersAiEmbedder(ai.ai);
    return { ai, vectorize, kv, manifest, embedder, index: new VectorizeVectorIndex(vectorize, manifest) };
  }

  it("reconcile is idempotent: once the head is recorded a repeat does nothing", async () => {
    const p = parts();
    const store = await seededStore(2);
    const deps = { store, embedder: p.embedder, index: p.index, manifest: p.manifest, kv: p.kv };
    expect(await reconcile(deps, new Date("2026-12-09T00:00:00Z"))).toEqual({ complete: true, paths: 2 });
    const calls = p.ai.calls.length;
    expect(await reconcile(deps, new Date("2026-12-09T00:00:00Z"))).toEqual({ complete: true, paths: 0 });
    expect(p.ai.calls.length).toBe(calls);
  });

  it("reconcile re-embeds only changed files and removes deleted ones", async () => {
    const p = parts();
    const store = await seededStore(3);
    const now = new Date("2026-12-09T00:00:00Z");
    const deps = { store, embedder: p.embedder, index: p.index, manifest: p.manifest, kv: p.kv };
    await reconcile(deps, now);
    const info = { tool: "t", actor: { client: "c", user: "u" } };
    const a0 = (await store.get("areas/a0.md"))!;
    await store.put("areas/a0.md", FILE("a0", "A different fact."), a0.version, info);
    const a2 = (await store.get("areas/a2.md"))!;
    await store.delete("areas/a2.md", a2.version, info);
    p.ai.calls.length = 0;

    expect(await reconcile(deps, now)).toEqual({ complete: true, paths: 2 });
    const embedded = p.ai.calls.flatMap((c) => c.inputs.text as string[]);
    expect(embedded.join("\n")).toContain("A different fact.");
    expect(embedded.join("\n")).not.toContain("Fact number 1.");
    expect(p.kv.store.has("idx:areas/a2.md")).toBe(false);
    expect(p.kv.store.has("idx:areas/a1.md")).toBe(true);
    for (const row of p.vectorize.rows.values()) expect(row.metadata.path).not.toBe("areas/a2.md");
  });

  it("reconcile caps the documents per batch but always makes progress", async () => {
    const p = parts();
    const store = new InMemoryStore();
    const big = (name: string) => FILE(name, "first.") + Array.from({ length: 150 }, (_, i) => `- [stated] ${name} fact ${i}. <!-- by:t at:2026-12-01 -->\n`).join("");
    await store.seed({ "areas/big1.md": big("big1"), "areas/big2.md": big("big2") });
    const deps = { store, embedder: p.embedder, index: p.index, manifest: p.manifest, kv: p.kv };
    expect(await reconcile(deps, new Date("2026-12-09T00:00:00Z"))).toEqual({ complete: false, paths: 1 });
    expect(await reconcile(deps, new Date("2026-12-09T00:00:00Z"))).toEqual({ complete: true, paths: 1 });
  });
});
