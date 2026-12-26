// The vector index when Cloudflare's services do not answer, answer late, or are asked for one file twice at once.
// Fictional data only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileCorpus } from "../src/core/retrieval/index.ts";
import { desiredVectorIds } from "../src/store/index/sync.ts";
import { InMemoryStore } from "../src/store/memory.ts";
import { TIMING } from "../src/worker/index-work.ts";
import { HEAD_KEY, MAX_TIMEOUTS, nightlyIndex, reconcile, resetReconcileState, retrievalDepsFromEnv } from "../src/worker/retrieval.ts";
import { fakeAi, fakeKv, fakeVectorize } from "./index-fakes.ts";

const NOW = new Date("2026-12-26T00:00:00Z");
const INFO = { tool: "t", actor: { client: "c", user: "u" } };
const file = (facts: string[]) =>
  `---\nname: Snoozly\ndescription: About it.\nupdated: 2026-12-01\n---\n${facts.map((f) => `- [stated] ${f} <!-- by:t at:2026-12-01 -->\n`).join("")}`;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const query = () => Float32Array.from(new Array(384).fill(0.1));

function setup() {
  const ai = fakeAi();
  const vectorize = fakeVectorize();
  const kv = fakeKv();
  const env = { AI: ai.ai, VECTORIZE: vectorize, INDEX_KV: kv } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
  const settle = async () => {
    while (pending.length > 0) await Promise.all(pending.splice(0));
  };
  return { ai, vectorize, kv, env, ctx, settle, bindings: { ai: ai.ai, vectorize, kv } };
}
type Setup = ReturnType<typeof setup>;

/** What Vectorize holds, what KV says it holds, and what the repository's files want. All three must be the same. */
async function states(s: Setup, files: Record<string, string>) {
  const held = [...s.vectorize.rows.values()].map((r) => r.metadata.id!).sort();
  const listed = [...s.kv.store].filter(([k]) => k.startsWith("idx:")).flatMap(([, v]) => JSON.parse(v.value) as string[]).sort();
  const wanted = (await Promise.all(Object.entries(files).map(([p, c]) => desiredVectorIds(fileCorpus(p, c, "v"))))).flat().sort();
  return { held, listed, wanted };
}
async function expectNoDrift(s: Setup, files: Record<string, string>) {
  const { held, listed, wanted } = await states(s, files);
  expect(held).toEqual(wanted);
  expect(listed).toEqual(wanted);
}

const normal = { ...TIMING };
let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  resetReconcileState();
  Object.assign(TIMING, { call: 25, piece: 400, bookkeeping: 100, snapshot: 50, pass: 3_000, between: 0 });
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  Object.assign(TIMING, normal);
  vi.restoreAllMocks();
});
const logged = () => errors.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");

describe("a call that never settles", () => {
  const never = () => new Promise<never>(() => undefined);

  it.each(["ai", "upsert", "put"] as const)("%s: costs that file one attempt, and the others and later searches go on", async (which) => {
    const s = setup();
    const files = { "areas/a.md": file(["Snoozly is blue."]), "areas/b.md": file(["Snoozly is round."]), "areas/c.md": file(["Snoozly is soft."]) };
    const store = new InMemoryStore();
    await store.seed(files);
    let hang = 1;
    const once = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => (...a: A): Promise<R> => (hang-- > 0 ? never() : f(...a));
    if (which === "ai") s.ai.ai.run = once(s.ai.ai.run.bind(s.ai.ai));
    if (which === "upsert") s.vectorize.upsert = once(s.vectorize.upsert);
    if (which === "put") s.kv.put = once(s.kv.put);
    const deps = retrievalDepsFromEnv(s.env, store, s.ctx)!;
    await deps.index!.query(query(), 5);
    await s.settle();
    expect(logged()).toMatch(/indexing areas\/a\.md \(attempt 1 of 3\) failed: .* did not answer within \d+ ms/);
    expect(s.kv.store.has("idx:areas/c.md")).toBe(true);
    expect(s.kv.store.has(HEAD_KEY)).toBe(false);
    await deps.index!.query(query(), 5);
    await s.settle();
    expect(s.kv.store.has(HEAD_KEY)).toBe(true);
    await expectNoDrift(s, files);
  });

  it("in every call: the pass gives up after a few files, and a later one does the work", async () => {
    const s = setup();
    const store = new InMemoryStore();
    const files = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`areas/a${i}.md`, file([`Snoozly has part ${i}.`])]));
    await store.seed(files);
    const real = s.ai.ai.run;
    let calls = 0;
    s.ai.ai.run = () => (calls++, never());
    const deps = retrievalDepsFromEnv(s.env, store, s.ctx)!;
    await deps.index!.query(query(), 5);
    await s.settle();
    expect(calls).toBe(MAX_TIMEOUTS);
    s.ai.ai.run = real;
    await deps.index!.query(query(), 5);
    await s.settle();
    await expectNoDrift(s, files);
  });

  it("in the snapshot, or in the reads before the first file: the next search tries again", async () => {
    const s = setup();
    const store = new InMemoryStore();
    const files = { "areas/a.md": file(["Snoozly is blue."]) };
    await store.seed(files);
    const real = store.snapshot.bind(store);
    const deps = retrievalDepsFromEnv(s.env, store, s.ctx)!;
    store.snapshot = never;
    await deps.index!.query(query(), 5);
    await s.settle();
    expect(logged()).toContain("index reconcile failed");
    store.snapshot = real;
    const list = s.kv.list;
    s.kv.list = never;
    await deps.index!.query(query(), 5);
    await s.settle();
    s.kv.list = list;
    await deps.index!.query(query(), 5);
    await s.settle();
    await expectNoDrift(s, files);
  });

  it("a pass cut off with its request, timers and all, does not stop later ones", async () => {
    const s = setup();
    const store = new InMemoryStore();
    const files = { "areas/a.md": file(["Snoozly is blue."]) };
    await store.seed(files);
    TIMING.pass = 1_500;
    TIMING.piece = 300;
    const real = globalThis.setTimeout;
    const ai = s.ai.ai.run;
    s.ai.ai.run = never;
    vi.stubGlobal("setTimeout", () => 0);
    const deps = retrievalDepsFromEnv(s.env, store, s.ctx)!;
    await deps.index!.query(query(), 5); // nothing of this pass will ever end
    await new Promise((r) => real(r, 50));
    vi.unstubAllGlobals();
    s.ai.ai.run = ai;
    await deps.index!.query(query(), 5);
    expect(s.kv.store.has("idx:areas/a.md")).toBe(false); // still within the first one's time
    await wait(1_500);
    const later = setupCtx();
    await retrievalDepsFromEnv(s.env, store, later.ctx)!.index!.query(query(), 5);
    await later.settle();
    expect(logged()).toContain("never ended");
    await expectNoDrift(s, files);
  });

  it("in a write's update: later writes of any file are indexed", async () => {
    const s = setup();
    const real = s.vectorize.upsert;
    s.vectorize.upsert = never;
    const deps = retrievalDepsFromEnv(s.env, new InMemoryStore(), s.ctx)!;
    await deps.onWrite!({ path: "areas/a.md", content: file(["Snoozly is blue."]), version: "1" });
    await wait(5);
    await deps.onWrite!({ path: "areas/b.md", content: file(["Snoozly is round."]), version: "1" });
    await wait(TIMING.call);
    s.vectorize.upsert = real;
    await deps.onWrite!({ path: "areas/a.md", content: file(["Snoozly is green."]), version: "2" });
    await s.settle();
    expect(logged()).toContain("index update failed: Vectorize upsert did not answer");
    await deps.onWrite!({ path: "areas/b.md", content: file(["Snoozly is round."]), version: "1" });
    await s.settle();
    await expectNoDrift(s, { "areas/a.md": file(["Snoozly is green."]), "areas/b.md": file(["Snoozly is round."]) });
  });

  function setupCtx() {
    const pending: Promise<unknown>[] = [];
    return { ctx: { waitUntil: (p: Promise<unknown>) => void pending.push(p) }, settle: () => Promise.all(pending) };
  }
});

describe("a service that is down", () => {
  const down = () => Promise.reject(new Error("service unavailable (request 81234)"));
  const failed = (s: Setup) => [...s.kv.store.keys()].filter((k) => k.startsWith("idx-failed:"));
  async function many(n: number) {
    const store = new InMemoryStore();
    const files = Object.fromEntries(Array.from({ length: n }, (_, i) => [`areas/a${i}.md`, file([`Snoozly has part ${i}.`])]));
    await store.seed(files);
    return { store, files };
  }

  it.each(["ai", "upsert", "manifest"] as const)("%s: every pass ends after 3 files and takes others first next time; all are indexed once it is back", async (which) => {
    const s = setup();
    const { store, files } = await many(9);
    const real = { run: s.ai.ai.run, upsert: s.vectorize.upsert, put: s.kv.put };
    let calls = 0;
    const count = () => (calls++, down());
    if (which === "ai") s.ai.ai.run = count;
    if (which === "upsert") s.vectorize.upsert = count;
    if (which === "manifest") s.kv.put = (key, ...rest) => (key.startsWith("idx:") ? count() : real.put(key, ...rest));
    for (let pass = 1; pass <= 6; pass++) {
      resetReconcileState(); // the object may have left memory in between
      await new Promise((r) => setTimeout(r, 2));
      const before = calls;
      expect(await reconcile({ store, ...s.bindings }, NOW)).toMatchObject({ complete: false, paths: 0, skipped: 0 });
      expect(calls - before).toBe(MAX_TIMEOUTS);
      expect(failed(s)).toHaveLength(Math.min(9, pass * 3));
    }
    expect(s.kv.store.has(HEAD_KEY)).toBe(false);
    s.ai.ai.run = real.run;
    s.vectorize.upsert = real.upsert;
    s.kv.put = real.put;
    expect(await reconcile({ store, ...s.bindings }, NOW)).toMatchObject({ complete: true, skipped: 0 });
    expect(failed(s)).toEqual([]);
    await expectNoDrift(s, files);
  });

  it.each(["new object", "same object"])("three bad files that look like an outage do not keep the others out, and the index completes (%s)", async (where) => {
    const s = setup();
    const { store } = await many(6);
    const real = s.ai.ai.run;
    s.ai.ai.run = (model, inputs) => (/part [012]\./.test(String(inputs.text)) ? down() : real(model, inputs));
    const results = [];
    for (let i = 0; i < 4; i++) {
      if (where === "new object") resetReconcileState();
      await new Promise((r) => setTimeout(r, 2));
      results.push(await reconcile({ store, ...s.bindings }, NOW));
    }
    expect(results.map((r) => r.paths)).toEqual([0, 3, 0, 0]);
    expect(results[3]).toMatchObject({ complete: true, skipped: 3 });
    expect(s.kv.store.has("idx:areas/a5.md")).toBe(true);
  });

  it("bad files do not keep the others out when the repo changes before every pass, also not files that failed once", async () => {
    const s = setup();
    const { store } = await many(8);
    const real = s.ai.ai.run;
    let outage = true;
    s.ai.ai.run = (model, inputs) => (outage || /part [012]\./.test(String(inputs.text)) ? down() : real(model, inputs));
    for (let i = 0; i < 9; i++) {
      if (i === 3) outage = false; // by now every file has failed once
      const old = await store.get("areas/a7.md");
      await store.put("areas/a7.md", file([`Snoozly has part 7, change ${i}.`]), old!.version, INFO);
      resetReconcileState();
      await new Promise((r) => setTimeout(r, 2)); // passes are a minute apart in life, and failures are ordered by time
      await reconcile({ store, ...s.bindings }, NOW);
    }
    for (const n of [3, 4, 5, 6, 7]) expect(s.kv.store.has(`idx:areas/a${n}.md`)).toBe(true);
  });

  it("failures with different errors do not end the pass", async () => {
    const s = setup();
    const { store } = await many(4);
    let n = 0;
    s.ai.ai.run = () => Promise.reject(new Error(`bad input ${"xyzw"[n++ % 4]}`));
    await reconcile({ store, ...s.bindings }, NOW);
    expect(failed(s)).toHaveLength(4);
  });
});

describe("a call that lands after it was given up on", () => {
  /** Makes the next call of `name` take effect only when the returned function is called. */
  function delay<K extends string>(target: Record<K, (...a: never[]) => Promise<unknown>>, name: K): () => Promise<void> {
    const real = target[name];
    let go = (): void => undefined;
    const gate = new Promise<void>((r) => (go = r));
    target[name] = ((...a: never[]) => {
      target[name] = real;
      return gate.then(() => real(...a));
    }) as (typeof target)[K];
    return async () => {
      go();
      await wait(60);
    };
  }

  async function writes(s: Setup) {
    const store = new InMemoryStore();
    const deps = retrievalDepsFromEnv(s.env, store)!;
    const put = async (facts: string[]) => {
      const old = await store.get("areas/a.md");
      await store.put("areas/a.md", file(facts), old?.version ?? null, INFO);
      await deps.onWrite!({ path: "areas/a.md", content: file(facts), version: "x" }).catch(() => undefined);
    };
    return { store, put };
  }

  it("an old upsert leaves no vector behind", async () => {
    const s = setup();
    const { store, put } = await writes(s);
    const land = delay(s.vectorize as never, "upsert" as never);
    await put(["Snoozly is blue."]);
    await put(["Snoozly is green."]);
    await expectNoDrift(s, { "areas/a.md": file(["Snoozly is green."]) });
    expect((await reconcile({ store, ...s.bindings }, NOW)).complete).toBe(true);
    await land();
    expect(s.kv.store.has(HEAD_KEY)).toBe(false);
    expect(await reconcile({ store, ...s.bindings }, NOW)).toMatchObject({ complete: true, paths: 1 });
    await expectNoDrift(s, { "areas/a.md": file(["Snoozly is green."]) });
  });

  it("an old delete does not take away a vector that is wanted again", async () => {
    const s = setup();
    const { store, put } = await writes(s);
    await put(["Snoozly is blue.", "Snoozly is round."]);
    const land = delay(s.vectorize as never, "deleteByIds" as never);
    await put(["Snoozly is blue."]);
    await put(["Snoozly is blue.", "Snoozly is round."]);
    await land();
    await reconcile({ store, ...s.bindings }, NOW);
    await expectNoDrift(s, { "areas/a.md": file(["Snoozly is blue.", "Snoozly is round."]) });
  });

  it("an old manifest write does not stay over a newer one", async () => {
    const s = setup();
    const { put } = await writes(s);
    const land = delay(s.kv as never, "put" as never);
    await put(["Snoozly is blue."]);
    await put(["Snoozly is green."]);
    await expectNoDrift(s, { "areas/a.md": file(["Snoozly is green."]) });
    await land();
    await expectNoDrift(s, { "areas/a.md": file(["Snoozly is green."]) });
  });
});

/** A small generator, so a failing sequence can be run again. */
function random(seed: number): () => number {
  let x = seed * 7919 + 13;
  return () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
}

describe("overlapping updates", () => {
  const COLOURS = ["blue", "green", "red", "white", "round", "soft", "warm", "quiet"];

  async function sequence(seed: number, faults: boolean) {
    const s = setup();
    TIMING.call = faults ? 12 : 1_000;
    TIMING.piece = 5_000;
    TIMING.pass = 60_000;
    const rnd = random(seed);
    let calm = false;
    const slow = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
      const late = faults && !calm && rnd() < 0.15;
      if (faults && !calm && rnd() < 0.05) throw new Error("service error");
      await wait(late ? 15 + rnd() * 30 : rnd() * 4);
      return f(...a);
    };
    s.kv.get = slow(s.kv.get);
    s.kv.put = slow(s.kv.put);
    s.kv.delete = slow(s.kv.delete);
    s.vectorize.upsert = slow(s.vectorize.upsert);
    s.vectorize.deleteByIds = slow(s.vectorize.deleteByIds);
    s.ai.ai.run = slow(s.ai.ai.run);
    const store = new InMemoryStore();
    const files: Record<string, string> = {};
    for (let i = 0; i < 6; i++) {
      const path = faults && rnd() < 0.3 ? "areas/b.md" : "areas/a.md";
      const content = file(COLOURS.filter(() => rnd() < 0.5).map((c) => `Snoozly is ${c}.`));
      files[path] = content;
      const old = await store.get(path);
      if (old?.content !== content) await store.put(path, content, old?.version ?? null, INFO);
      // Every request has its own dependencies.
      await retrievalDepsFromEnv(s.env, store, s.ctx)!.onWrite!({ path, content, version: String(i) });
      if (faults && rnd() < 0.3) s.ctx.waitUntil(reconcile({ store, ...s.bindings }, NOW).catch(() => undefined));
      await wait(rnd() * 5);
    }
    await s.settle();
    if (faults) {
      calm = true;
      TIMING.call = 1_000;
      await wait(150); // everything late has landed
      expect((await reconcile({ store, ...s.bindings }, NOW)).skipped).toBe(0);
    }
    await expectNoDrift(s, files);
  }

  it("of one file lose nothing: 40 random sequences", async () => {
    for (let seed = 0; seed < 40; seed++) await sequence(seed, false);
  }, 60_000);

  it("with calls that fail, or land late, and reconciles in between: one more reconcile puts all right", async () => {
    for (let seed = 0; seed < 40; seed++) await sequence(seed, true);
  }, 60_000);

  it("a reconcile does not put back the text a write has just replaced", async () => {
    const s = setup();
    const store = new InMemoryStore();
    await store.seed({ "areas/a.md": file(["Snoozly is blue."]), "areas/b.md": file(["Snoozly is round."]) });
    const real = s.ai.ai.run;
    let wrote: Promise<void> | undefined;
    s.ai.ai.run = async (...a) => {
      if (!wrote) {
        const old = (await store.get("areas/b.md"))!;
        await store.put("areas/b.md", file(["Snoozly is square."]), old.version, INFO);
        wrote = retrievalDepsFromEnv(s.env, store)!.onWrite!({ path: "areas/b.md", content: file(["Snoozly is square."]), version: "2" });
      }
      return real(...a);
    };
    expect(await reconcile({ store, ...s.bindings }, NOW)).toMatchObject({ complete: false, paths: 1 });
    await wrote;
    await expectNoDrift(s, { "areas/a.md": file(["Snoozly is blue."]), "areas/b.md": file(["Snoozly is square."]) });
    expect(await reconcile({ store, ...s.bindings }, NOW)).toMatchObject({ complete: true, paths: 0 });
  });
});

describe("limits", () => {
  beforeEach(() => Object.assign(TIMING, normal));

  it("deletes at most 100 ids per call", async () => {
    const s = setup();
    const sizes: number[] = [];
    const real = s.vectorize.deleteByIds;
    s.vectorize.deleteByIds = (ids) => (sizes.push(ids.length), real(ids));
    const deps = retrievalDepsFromEnv(s.env, new InMemoryStore())!;
    await deps.onWrite!({ path: "areas/a.md", content: file(Array.from({ length: 250 }, (_, i) => `Snoozly has part ${i}.`)), version: "1" });
    const all = s.vectorize.rows.size;
    await deps.onWrite!({ path: "areas/a.md", content: null, version: null });
    expect(Math.max(...sizes)).toBe(100);
    expect(sizes.reduce((a, b) => a + b)).toBe(all);
    expect(s.vectorize.rows.size).toBe(0);
  });

  it("fills 80 files with 2,000 lines in at most two passes", async () => {
    const s = setup();
    const store = new InMemoryStore();
    const files = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`areas/a${i}.md`, file(Array.from({ length: 25 }, (__, j) => `Snoozly has part ${i} of kind ${j}.`))]));
    await store.seed(files);
    const first = await reconcile({ store, ...s.bindings }, NOW);
    const second = await reconcile({ store, ...s.bindings }, NOW);
    expect(first.subrequests).toBeLessThan(500);
    expect(second.complete).toBe(true);
    await expectNoDrift(s, files);
  });

  it("ends the pass, without blaming a file, when Cloudflare allows no more calls", async () => {
    const s = setup();
    const store = new InMemoryStore();
    const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`areas/a${i}.md`, file([`Snoozly has part ${i}.`])]));
    await store.seed(files);
    const real = s.vectorize.upsert;
    let left = 3;
    s.vectorize.upsert = (v) => (left-- > 0 ? real(v) : Promise.reject(new Error("Too many subrequests by single Worker invocation.")));
    expect(await reconcile({ store, ...s.bindings }, NOW)).toMatchObject({ complete: false, paths: 3 });
    expect([...s.kv.store.keys()].filter((k) => k.startsWith("idx-failed:"))).toEqual([]);
    left = 3;
    expect(await reconcile({ store, ...s.bindings }, NOW)).toMatchObject({ complete: true, paths: 3 });
    await expectNoDrift(s, files);
  });

  it("the nightly job fills the index without a search, and does nothing without the bindings", async () => {
    const s = setup();
    const store = new InMemoryStore();
    const files = { "areas/a.md": file(["Snoozly is blue."]) };
    await store.seed(files);
    await nightlyIndex({} as Env, store, NOW);
    expect(s.kv.ops).toEqual([]);
    await nightlyIndex(s.env, store, NOW);
    expect(s.kv.store.has(HEAD_KEY)).toBe(true);
    await expectNoDrift(s, files);
  });
});
