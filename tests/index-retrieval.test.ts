import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryStore } from "../src/store/memory.ts";
import {
  FAILED_PREFIX,
  HEAD_KEY,
  MAX_ATTEMPTS,
  ON_WRITE_MAX_DOCS,
  RECONCILE_MAX_DOCS,
  RECONCILE_SUBREQUEST_BUDGET,
  pathSyncCost,
  reconcile,
  rerankEnabled,
  resetReconcileState,
  retrievalDepsFromEnv,
} from "../src/worker/retrieval.ts";
import { fakeAi, fakeKv, fakeVectorize } from "./index-fakes.ts";

const FILE = (name: string, fact: string) =>
  `---\nname: ${name}\ndescription: ${name} notes.\naliases: []\nsources: [t]\nupdated: 2026-12-01\n---\n- [stated] ${fact} <!-- by:t at:2026-12-01 -->\n`;

function makeEnv(aiOpts: Parameters<typeof fakeAi>[0] = {}, vars: { RERANK?: string } = {}) {
  const ai = fakeAi(aiOpts);
  const vectorize = fakeVectorize();
  const kv = fakeKv();
  const oauthKv = fakeKv();
  const env = { AI: ai.ai, VECTORIZE: vectorize, INDEX_KV: kv, OAUTH_KV: oauthKv, ...vars } as unknown as Env;
  return { env, ai, vectorize, kv, oauthKv };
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

vi.setConfig({ testTimeout: 30_000 }); // some tests index 300 files
beforeEach(() => resetReconcileState());
afterEach(() => vi.restoreAllMocks());

describe("retrievalDepsFromEnv", () => {
  it("is undefined (lexical only) unless AI, VECTORIZE and INDEX_KV are all bound", async () => {
    const { env } = makeEnv();
    const store = new InMemoryStore();
    expect(retrievalDepsFromEnv({ ...env, AI: undefined } as Env, store)).toBeUndefined();
    expect(retrievalDepsFromEnv({ ...env, VECTORIZE: undefined } as Env, store)).toBeUndefined();
    expect(retrievalDepsFromEnv({ ...env, INDEX_KV: undefined } as Env, store)).toBeUndefined();
    expect(retrievalDepsFromEnv({} as Env, store)).toBeUndefined();
  });

  it("returns embedder, index and onWrite, and no reranker by default", () => {
    const deps = retrievalDepsFromEnv(makeEnv().env, new InMemoryStore());
    expect(deps?.embedder?.model).toBe("@cf/baai/bge-small-en-v1.5");
    expect(deps?.reranker).toBeUndefined();
    expect(deps && "reranker" in deps).toBe(false);
    expect(deps?.index).toBeDefined();
    expect(deps?.onWrite).toBeTypeOf("function");
  });

  it("adds the Workers AI reranker only when RERANK is on", () => {
    expect(retrievalDepsFromEnv(makeEnv({}, { RERANK: "on" }).env, new InMemoryStore())?.reranker?.model).toBe("@cf/baai/bge-reranker-base");
    expect(retrievalDepsFromEnv(makeEnv({}, { RERANK: " ON " }).env, new InMemoryStore())?.reranker).toBeDefined();
    for (const value of ["off", "", "true", "1", "yes"]) {
      expect(retrievalDepsFromEnv(makeEnv({}, { RERANK: value }).env, new InMemoryStore())?.reranker).toBeUndefined();
    }
    expect(rerankEnabled({})).toBe(false);
  });

  it("keeps index manifests in INDEX_KV and never writes to OAUTH_KV", async () => {
    const { env, kv, oauthKv } = makeEnv();
    const { ctx, settle } = makeCtx();
    const store = await seededStore(2);
    const deps = retrievalDepsFromEnv(env, store, ctx)!;
    await deps.index!.query(Float32Array.from(new Array(384).fill(0.1)), 5);
    await settle();
    await deps.onWrite!({ path: "areas/a0.md", content: FILE("a0", "Launch is in March."), version: "v2" });
    await settle();
    expect(kv.store.has("idx:areas/a0.md")).toBe(true);
    expect(kv.store.has("idx:areas/a1.md")).toBe(true);
    expect(kv.store.has(HEAD_KEY)).toBe(true);
    expect(oauthKv.ops).toEqual([]);
  });

  it("a one-line edit writes the file's manifest once, and embeds one text in one call", async () => {
    const { env, kv, ai } = makeEnv();
    const deps = retrievalDepsFromEnv(env, new InMemoryStore())!;
    const two = FILE("a", "Launch is in March.") + "- [stated] The team has three people. <!-- by:t at:2026-12-01 -->\n";
    await deps.onWrite!({ path: "areas/a.md", content: two, version: "v1" });
    kv.ops.length = 0;
    ai.calls.length = 0;
    await deps.onWrite!({ path: "areas/a.md", content: two.replace("three", "four"), version: "v2" });
    expect(kv.ops.filter((op) => op === "put idx:areas/a.md")).toHaveLength(1);
    expect(kv.ops.filter((op) => op.startsWith("put ") || op.startsWith("delete "))).toEqual(["put idx:areas/a.md"]);
    expect(ai.calls.map((c) => (c.inputs.text as string[]).length)).toEqual([1]);
  });

  it("onWrite embeds 100 texts per AI call and leaves lines past ON_WRITE_MAX_DOCS to the self-heal", async () => {
    const { env, ai, vectorize, kv } = makeEnv();
    const deps = retrievalDepsFromEnv(env, new InMemoryStore())!;
    const big = FILE("big", "first.") + manyLines("big", ON_WRITE_MAX_DOCS + 99);
    await deps.onWrite!({ path: "areas/big.md", content: big, version: "v1" });
    expect(ai.calls.map((c) => (c.inputs.text as string[]).length)).toEqual([100, 100, 100, 100, 100]);
    expect(vectorize.rows.size).toBe(ON_WRITE_MAX_DOCS);
    expect(JSON.parse(kv.store.get("idx:areas/big.md")!.value)).toHaveLength(ON_WRITE_MAX_DOCS);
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
  const NOW = new Date("2026-12-09T00:00:00Z");
  const query = () => Float32Array.from(new Array(384).fill(0.1));

  it("a search schedules one reconcile; later searches finish the job and record the head", async () => {
    const { env, vectorize, kv } = makeEnv();
    const store = await seededStore(300);
    const { ctx, settle } = makeCtx();
    const deps = retrievalDepsFromEnv(env, store, ctx)!;

    await deps.index!.query(query(), 5);
    await deps.index!.query(query(), 5); // throttled: still one reconcile
    await settle();
    const firstPass = [...kv.store.keys()].filter((k) => k.startsWith("idx:")).length;
    expect(firstPass).toBeGreaterThan(0);
    expect(firstPass).toBeLessThan(300);
    expect(kv.store.has(HEAD_KEY)).toBe(false);

    for (let i = 0; i < 5 && !kv.store.has(HEAD_KEY); i++) {
      resetReconcileState(); // pretend a minute has passed
      await deps.index!.query(query(), 5);
      await settle();
    }
    expect([...kv.store.keys()].filter((k) => k.startsWith("idx:"))).toHaveLength(300);
    expect(kv.store.get(HEAD_KEY)?.value).toBe((await store.snapshot()).head);
    expect(vectorize.rows.size).toBeGreaterThanOrEqual(300);
  });

  it("does not schedule anything without an execution context", async () => {
    const { env, kv } = makeEnv();
    const deps = retrievalDepsFromEnv(env, await seededStore(2))!;
    await deps.index!.query(query(), 5);
    expect(kv.ops).toEqual([]);
  });

  it("does not schedule anything for a request that may not (a batch), whose writes are still indexed", async () => {
    const { env, kv } = makeEnv();
    const { ctx, settle } = makeCtx();
    const store = await seededStore(2);
    const deps = retrievalDepsFromEnv(env, store, ctx, { reconcile: false })!;
    await deps.index!.query(query(), 5);
    await settle();
    expect(kv.ops).toEqual([]);
    await deps.onWrite!({ path: "areas/a0.md", content: FILE("a0", "Fact number 0."), version: "v" });
    await settle();
    expect(kv.store.has("idx:areas/a0.md")).toBe(true);
    await retrievalDepsFromEnv(env, store, ctx)!.index!.query(query(), 5);
    await settle();
    expect(kv.store.has(HEAD_KEY)).toBe(true);
  });

  it("logs a failed reconcile and allows a later one", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = makeEnv();
    const store = await seededStore(1);
    store.snapshot = async () => {
      throw new Error("github down");
    };
    const { ctx, settle } = makeCtx();
    const deps = retrievalDepsFromEnv(env, store, ctx)!;
    await deps.index!.query(query(), 5);
    await settle();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("index reconcile failed: github down"));
  });

  function parts(aiOpts: Parameters<typeof fakeAi>[0] = {}) {
    const ai = fakeAi(aiOpts);
    const vectorize = fakeVectorize();
    const kv = fakeKv();
    return { ai, vectorize, kv, bindings: { ai: ai.ai, vectorize, kv } };
  }

  it("reconcile is idempotent: once the head is recorded a repeat does nothing", async () => {
    const p = parts();
    const store = await seededStore(2);
    const deps = { store, ...p.bindings };
    expect(await reconcile(deps, NOW)).toMatchObject({ complete: true, paths: 2, skipped: 0 });
    const calls = p.ai.calls.length;
    expect(await reconcile(deps, NOW)).toEqual({ complete: true, paths: 0, skipped: 0, subrequests: 2 });
    expect(p.ai.calls.length).toBe(calls);
  });

  it("reconcile re-embeds only changed files and removes deleted ones", async () => {
    const p = parts();
    const store = await seededStore(3);
    const deps = { store, ...p.bindings };
    await reconcile(deps, NOW);
    const info = { tool: "t", actor: { client: "c", user: "u" } };
    const a0 = (await store.get("areas/a0.md"))!;
    await store.put("areas/a0.md", FILE("a0", "A different fact."), a0.version, info);
    const a2 = (await store.get("areas/a2.md"))!;
    await store.delete("areas/a2.md", a2.version, info);
    p.ai.calls.length = 0;

    expect(await reconcile(deps, NOW)).toMatchObject({ complete: true, paths: 2 });
    const embedded = p.ai.calls.flatMap((c) => c.inputs.text as string[]);
    expect(embedded.join("\n")).toContain("A different fact.");
    expect(embedded.join("\n")).not.toContain("Fact number 1.");
    expect(p.kv.store.has("idx:areas/a2.md")).toBe(false);
    expect(p.kv.store.has("idx:areas/a1.md")).toBe(true);
    for (const row of p.vectorize.rows.values()) expect(row.metadata.path).not.toBe("areas/a2.md");
  });

  it("reconcile keeps the vectors of a file that is there but could not be read", async () => {
    const p = parts();
    const store = await seededStore(2);
    await reconcile({ store, ...p.bindings }, NOW);
    const before = [...p.vectorize.rows.keys()].sort();
    const partly = Object.assign(Object.create(store) as typeof store, {
      snapshot: async () => {
        const snap = await store.snapshot();
        return { head: "next", files: snap.files.filter((f) => f.path !== "areas/a1.md"), unread: [{ path: "areas/a1.md", reason: "it is not a text file" }] };
      },
    });
    expect(await reconcile({ store: partly, ...p.bindings }, NOW)).toMatchObject({ complete: true, paths: 0 });
    expect([...p.vectorize.rows.keys()].sort()).toEqual(before);
  });

  it("worst-case cost per file: manifest read, embeds, upserts, delete, manifest write, failure record", () => {
    expect(pathSyncCost(0, 0)).toBe(3);
    expect(pathSyncCost(0, 1)).toBe(4);
    expect(pathSyncCost(1, 100)).toBe(6);
    expect(pathSyncCost(200, 0)).toBe(6);
    expect(pathSyncCost(201, 250)).toBe(11);
  });

  it("splits a 1,200-line file under the 64 KB cap across reconciles, within the budget on every pass", async () => {
    const p = parts();
    const store = new InMemoryStore();
    const big = FILE("big", "first.") + manyLines("big", 1199);
    expect(new TextEncoder().encode(big).length).toBeLessThan(64 * 1024);
    await store.seed({ "areas/big.md": big, "areas/after.md": FILE("after", "Comes after the big file.") });
    const deps = { store, ...p.bindings };
    const indexedLines = () => JSON.parse(p.kv.store.get("idx:areas/big.md")?.value ?? "[]").length as number;

    const passes: { subrequests: number; lines: number }[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await reconcile(deps, NOW);
      passes.push({ subrequests: r.subrequests, lines: indexedLines() });
      expect(r.subrequests).toBeLessThanOrEqual(RECONCILE_SUBREQUEST_BUDGET);
      if (r.complete) break;
    }
    const docs = passes.at(-1)!.lines;
    expect(docs).toBeGreaterThanOrEqual(1200);
    expect(passes.length).toBeGreaterThanOrEqual(Math.ceil(docs / RECONCILE_MAX_DOCS));
    // Every pass but the last adds lines; none adds more than RECONCILE_MAX_DOCS.
    passes.slice(0, -1).reduce((before, pass) => {
      expect(pass.lines).toBeGreaterThan(before);
      expect(pass.lines - before).toBeLessThanOrEqual(RECONCILE_MAX_DOCS);
      return pass.lines;
    }, 0);
    // Texts per AI call never exceed the documented 100.
    expect(Math.max(...p.ai.calls.map((c) => (c.inputs.text as string[]).length))).toBeLessThanOrEqual(100);
    expect(p.kv.store.has("idx:areas/after.md")).toBe(true);
    expect(p.kv.store.get(HEAD_KEY)?.value).toBe((await store.snapshot()).head);
    expect([...p.vectorize.rows.values()].filter((r) => r.metadata.path === "areas/big.md")).toHaveLength(docs);
  });

  it("stops before the budget when many files are out of date", async () => {
    const p = parts();
    const store = await seededStore(300);
    const r = await reconcile({ store, ...p.bindings }, NOW);
    expect(r.complete).toBe(false);
    expect(r.paths).toBeGreaterThan(0);
    expect(r.subrequests).toBeLessThanOrEqual(RECONCILE_SUBREQUEST_BUDGET);
    expect(r.subrequests).toBeGreaterThan(RECONCILE_SUBREQUEST_BUDGET - pathSyncCost(RECONCILE_MAX_DOCS, 0));
  });

  it("a file that keeps failing is recorded, then skipped, and does not block the files after it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = parts({ failOn: "POISON" });
    const store = new InMemoryStore();
    await store.seed({
      "areas/a-bad.md": FILE("a-bad", "POISON pill."),
      "areas/b-good.md": FILE("b-good", "A good fact."),
      "areas/c-good.md": FILE("c-good", "Another good fact."),
    });
    const head = (await store.snapshot()).head;
    const deps = { store, ...p.bindings };

    const first = await reconcile(deps, NOW);
    expect(first).toMatchObject({ complete: false, paths: 2, skipped: 0 });
    expect(p.kv.store.has("idx:areas/b-good.md")).toBe(true);
    expect(p.kv.store.has("idx:areas/c-good.md")).toBe(true);
    expect(p.kv.store.get(`${FAILED_PREFIX}areas/a-bad.md`)?.metadata).toEqual({ count: 1, head, at: expect.any(Number) });

    for (let i = 2; i <= MAX_ATTEMPTS; i++) {
      expect(await reconcile(deps, NOW)).toMatchObject({ complete: false, skipped: 0 });
      expect(p.kv.store.get(`${FAILED_PREFIX}areas/a-bad.md`)?.metadata).toEqual({ count: i, head, at: expect.any(Number) });
    }
    expect(JSON.parse(p.kv.store.get(`${FAILED_PREFIX}areas/a-bad.md`)!.value)).toMatchObject({ count: MAX_ATTEMPTS, head, error: expect.stringContaining("POISON") });

    p.ai.calls.length = 0;
    expect(await reconcile(deps, NOW)).toMatchObject({ complete: true, paths: 0, skipped: 1 });
    expect(p.ai.calls).toEqual([]);
    expect(p.kv.store.get(HEAD_KEY)?.value).toBe(head);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("except areas/a-bad.md"));
  });

  it("a skipped file is tried again after the repo changes, and its record goes once it indexes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = parts({ failOn: "POISON" });
    const store = new InMemoryStore();
    await store.seed({ "areas/a-bad.md": FILE("a-bad", "POISON pill."), "areas/b-good.md": FILE("b-good", "Fine.") });
    const deps = { store, ...p.bindings };
    for (let i = 0; i <= MAX_ATTEMPTS; i++) await reconcile(deps, NOW);
    expect(p.kv.store.has(HEAD_KEY)).toBe(true);

    // An unrelated write changes the head: the failing file gets fresh attempts.
    const info = { tool: "t", actor: { client: "c", user: "u" } };
    const good = (await store.get("areas/b-good.md"))!;
    await store.put("areas/b-good.md", FILE("b-good", "Still fine."), good.version, info);
    const newHead = (await store.snapshot()).head;
    expect(await reconcile(deps, NOW)).toMatchObject({ complete: false, skipped: 0 });
    expect(p.kv.store.get(`${FAILED_PREFIX}areas/a-bad.md`)?.metadata).toEqual({ count: 1, head: newHead, at: expect.any(Number) });

    // Fixing the file clears its record.
    const bad = (await store.get("areas/a-bad.md"))!;
    await store.put("areas/a-bad.md", FILE("a-bad", "A cured fact."), bad.version, info);
    expect(await reconcile(deps, NOW)).toMatchObject({ complete: true, skipped: 0 });
    expect(p.kv.store.has(`${FAILED_PREFIX}areas/a-bad.md`)).toBe(false);
    expect(p.kv.store.has("idx:areas/a-bad.md")).toBe(true);
  });

  it("failure records are written with a TTL and ignored if their metadata is unusable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = parts({ failOn: "POISON" });
    const store = new InMemoryStore();
    await store.seed({ "areas/a-bad.md": FILE("a-bad", "POISON pill.") });
    p.kv.store.set(`${FAILED_PREFIX}areas/a-bad.md`, { value: "{}", metadata: { count: "lots" } });
    await reconcile({ store, ...p.bindings }, NOW);
    expect(p.kv.store.get(`${FAILED_PREFIX}areas/a-bad.md`)?.metadata).toMatchObject({ count: 1 });
    expect(p.kv.ttls.get(`${FAILED_PREFIX}areas/a-bad.md`)).toBe(30 * 24 * 60 * 60);
  });
});

function manyLines(name: string, n: number): string {
  return Array.from({ length: n }, (_, i) => `- [stated] ${name} fact ${i}. <!-- by:t at:2026-12-01 -->\n`).join("");
}
