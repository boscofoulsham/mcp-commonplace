import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { loadCorpus } from "../bench/load.ts";
import { parseSystemNames } from "../bench/system-names.ts";
import { createSystems, v1IdMapper, type BenchSystem, type SystemEnv } from "../bench/systems.ts";
import { InMemoryVectorIndex } from "../src/store/index/local.ts";
import { syncIndex } from "../src/store/index/sync.ts";
import type { Reranker } from "../src/core/types.ts";
import { FakeEmbedder } from "./bench-fake-embedder.ts";

/** Scores a passage 1 when it contains `word`, else 0, and records every batch it was asked to score. */
class ScoreByWord implements Reranker {
  readonly model = "test/score-by-word";
  readonly calls: string[][] = [];
  private readonly word: string;
  constructor(word: string) {
    this.word = word;
  }
  async rerank(_query: string, texts: string[]): Promise<number[]> {
    this.calls.push(texts);
    return texts.map((t) => (t.includes(this.word) ? 1 : 0));
  }
}

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "bench");
const NOW = new Date("2026-12-01T12:00:00Z");

let env: SystemEnv;
let denseEnv: SystemEnv;

beforeAll(async () => {
  const { snapshot, docs } = await loadCorpus(FIXTURE, NOW);
  env = { snapshot, docs, now: NOW };
  const embedder = new FakeEmbedder();
  const index = new InMemoryVectorIndex();
  await syncIndex(docs, embedder, index);
  denseEnv = { ...env, deps: { embedder, index } };
});

const find = (systems: BenchSystem[], name: string): BenchSystem => {
  const s = systems.find((x) => x.name === name);
  if (!s) throw new Error(`no system ${name}`);
  return s;
};

describe("parseSystemNames", () => {
  it("accepts the known names and rejects others by name", () => {
    expect(parseSystemNames("v1, bm25,hybrid+rerank")).toEqual(["v1", "bm25", "hybrid+rerank"]);
    expect(() => parseSystemNames("v1,colbert")).toThrow(/unknown system "colbert"/);
  });
});

describe("createSystems", () => {
  it("never fakes hybrid+rerank: without a reranker it is unavailable, with the reason when one failed to load", async () => {
    for (const [e, reason] of [
      [denseEnv, /reranker was not loaded/],
      [{ ...denseEnv, rerankerUnavailable: "the local reranker could not load: offline" }, /could not load: offline/],
      [{ ...env, reranker: new ScoreByWord("embargo") }, /not embedded/],
    ] as const) {
      const s = find(createSystems(e, ["hybrid+rerank"]), "hybrid+rerank");
      expect(s.unavailable).toMatch(reason);
      await expect(s.search({ text: "x" }, 5)).rejects.toThrow();
    }
  });

  it("hybrid+rerank reranks the fused top 20 with the loaded reranker", async () => {
    const reranker = new ScoreByWord("per month");
    const systems = createSystems({ ...denseEnv, reranker }, ["hybrid", "hybrid+rerank"]);
    const target = env.docs.find((d) => d.text.includes("Pro costs 9 pounds per month"))!.id;
    const fused = await find(systems, "hybrid").search({ text: "what happens on launch day?" }, 100);
    expect(fused[0]).not.toBe(target);
    expect(fused.indexOf(target)).toBeLessThan(20);
    const ids = await find(systems, "hybrid+rerank").search({ text: "what happens on launch day?" }, 5);
    expect(ids[0]).toBe(target);
    expect(reranker.calls).toHaveLength(1);
    expect(reranker.calls[0]!.length).toBe(Math.min(20, fused.length));
  });

  it("the hybrid row never reranks, even when the deps carry a reranker", async () => {
    const reranker = new ScoreByWord("embargo");
    const hybrid = find(createSystems({ ...denseEnv, deps: { ...denseEnv.deps, reranker }, reranker }, ["hybrid"]), "hybrid");
    await hybrid.search({ text: "launch day" }, 5);
    expect(reranker.calls).toEqual([]);
  });

  it("hybrid+rerank fails loudly instead of reporting fused order when the reranker fails", async () => {
    const broken: Reranker = { model: "broken", rerank: () => Promise.reject(new Error("model crashed")) };
    const s = find(createSystems({ ...denseEnv, reranker: broken }, ["hybrid+rerank"]), "hybrid+rerank");
    await expect(s.search({ text: "launch day" }, 5)).rejects.toThrow(/hybrid\+rerank degraded \(The reranker failed/);
  });

  it("marks dense and hybrid unavailable when nothing was embedded, but lexical systems still run", async () => {
    const systems = createSystems(env, ["v1", "bm25", "dense", "hybrid"]);
    expect(find(systems, "dense").unavailable).toBeDefined();
    expect(find(systems, "hybrid").unavailable).toBeDefined();
    expect(find(systems, "bm25").unavailable).toBeUndefined();
    expect((await find(systems, "bm25").search({ text: "press embargo" }, 5))[0]).toBe(
      env.docs.find((d) => d.text.includes("press embargo"))?.id,
    );
  });

  it("v1 returns retrieval ids that exist in the corpus", async () => {
    const ids = await find(createSystems(env, ["v1"]), "v1").search({ text: "press embargo launch day" }, 5);
    expect(ids.length).toBeGreaterThan(0);
    const known = new Set(env.docs.map((d) => d.id));
    for (const id of ids) expect(known.has(id)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("dense and hybrid run with an embedder and return distinct ids, best first, at most k", async () => {
    const systems = createSystems(denseEnv, ["dense", "hybrid"]);
    for (const name of ["dense", "hybrid"]) {
      const ids = await find(systems, name).search({ text: "press embargo on launch day" }, 3);
      expect(ids.length).toBeLessThanOrEqual(3);
      expect(ids[0]).toBe(env.docs.find((d) => d.text.includes("press embargo"))?.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("v2 systems honour as_of: a superseded line is excluded after it ended, present before", async () => {
    const bm25 = find(createSystems(env, ["bm25"]), "bm25");
    const old = env.docs.find((d) => d.text.includes("3 March 2027"))!.id;
    expect(await bm25.search({ text: "Snoozly launches 3 March 2027", asOf: "2026-12-01" }, 10)).not.toContain(old);
    expect(await bm25.search({ text: "Snoozly launches 3 March 2027", asOf: "2026-11-10" }, 10)).toContain(old);
  });
});

describe("v3 systems", () => {
  it("read the v3 embeddings only, and never borrow the v2 ones", async () => {
    expect(createSystems(denseEnv, ["v3-hybrid"])[0]!.unavailable).toMatch(/not embedded/);
    const s = createSystems({ ...env, depsV3: denseEnv.deps }, ["v3-hybrid", "hybrid", "v3-hybrid+rerank"]);
    expect(s[0]!.unavailable).toBeUndefined();
    expect(s[1]!.unavailable).toMatch(/not embedded/);
    expect(s[2]!.unavailable).toMatch(/reranker was not loaded/);
    expect((await s[0]!.search({ text: "press embargo on launch day" }, 3))[0]).toBe(env.docs.find((d) => d.text.includes("press embargo"))?.id);
  });

  it("only the +also rows use the other phrasings", async () => {
    const [plain, also] = createSystems(env, ["v3-lexical", "v3-lexical+also"]);
    const query = { text: "zebra", also: ["press embargo"] };
    expect(await plain!.search(query, 5)).toEqual([]);
    expect((await also!.search(query, 5))[0]).toBe(env.docs.find((d) => d.text.includes("press embargo"))?.id);
  });

  it("only the v3 systems report folded lines", () => {
    const [bm25, v3] = createSystems(env, ["bm25", "v3-lexical"]);
    expect(bm25!.folded).toBeUndefined();
    expect(v3!.folded).toBeTypeOf("function");
  });
});

describe("v1IdMapper", () => {
  it("maps body lines by line number and frontmatter hits to the file doc", () => {
    const toId = v1IdMapper(env.docs);
    const line = env.docs.find((d) => d.text.includes("press embargo"))!;
    expect(toId(line.path, line.line)).toBe(line.id);
    expect(toId("topics/launch.md", 1)).toBe("topics/launch.md#file");
  });

  it("fails loudly on a line the corpus does not have", () => {
    expect(() => v1IdMapper(env.docs)("topics/launch.md", 999)).toThrow(/not a line of the corpus/);
  });
});
