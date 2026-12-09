import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { loadCorpus } from "../bench/load.ts";
import { parseSystemNames } from "../bench/system-names.ts";
import { createSystems, v1IdMapper, type BenchSystem, type SystemEnv } from "../bench/systems.ts";
import { InMemoryVectorIndex } from "../src/store/index/local.ts";
import { syncIndex } from "../src/store/index/sync.ts";
import { FakeEmbedder } from "./bench-fake-embedder.ts";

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
  it("never fakes hybrid+rerank", async () => {
    const s = find(createSystems(denseEnv, ["hybrid+rerank"]), "hybrid+rerank");
    expect(s.unavailable).toMatch(/not available in Node/);
    await expect(s.search({ text: "x" }, 5)).rejects.toThrow();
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
