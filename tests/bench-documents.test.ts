// The documents suite (bench/suites/documents.ts) on the real benchmark corpus, lexical only: saved
// documents must not push memory facts out of search, the cap must be what keeps topic facts visible,
// and the planted document statements must be found. The same floors are in bench/thresholds.json.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { benchDocuments } from "../bench/documents.ts";
import { BENCH_NOW, BENCH_ROOT } from "../bench/env.ts";
import { loadBench } from "../bench/load.ts";
import { runDocuments, type DocumentQuery } from "../bench/suites/documents.ts";
import { buildCorpus } from "../src/core/retrieval/index.ts";
import { LIMITS } from "../src/core/types.ts";
import { InMemoryVectorIndex } from "../src/store/index/local.ts";
import { syncIndex } from "../src/store/index/sync.ts";
import { FakeEmbedder } from "./index-fakes.ts";

describe("documents suite", () => {
  it("keeps fact recall, finds the documents, and the cap protects topic facts", async () => {
    const data = await loadBench(BENCH_ROOT, BENCH_NOW);
    const files = await benchDocuments(BENCH_NOW);
    for (const f of files) expect(new TextEncoder().encode(f.content).length).toBeLessThanOrEqual(LIMITS.maxFileBytes);
    const queries = (await readFile(join(BENCH_ROOT, "queries", "documents.jsonl"), "utf8"))
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as DocumentQuery);
    const res = await runDocuments(data.snapshot, files, data.retrieval, queries, ["test"], BENCH_NOW);
    expect(res.documents.count).toBe(3);
    expect(res.facts.test!.retention!).toBeGreaterThanOrEqual(0.95);
    expect(res.docQueries.recall5).toBeGreaterThanOrEqual(0.9);
    expect(res.docQueries.alone).toBe(0);
    expect(res.topicQueries.recall5!).toBeGreaterThanOrEqual(0.75);
    expect(res.topicQueries.recall5!).toBeGreaterThan(res.topicQueries.recall5Uncapped!);
  }, 60_000);

  it("also measures hybrid search when given an embedder and an index holding the documents", async () => {
    const data = await loadBench(BENCH_ROOT, BENCH_NOW);
    const files = await benchDocuments(BENCH_NOW);
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    await syncIndex(buildCorpus({ head: "all", files: [...data.snapshot.files, ...files] }, BENCH_NOW), embedder, index);
    const factsOnly = new InMemoryVectorIndex();
    await syncIndex(buildCorpus(data.snapshot, BENCH_NOW), embedder, factsOnly);
    const queries: DocumentQuery[] = [{ id: "d-x", query: "who is recording the launch video voiceover?", document: "docs/app-v2-launch-planning-call" }];
    const res = await runDocuments(data.snapshot, files, data.retrieval.slice(0, 5), queries, ["test", "dev"], BENCH_NOW, { alone: { embedder, index: factsOnly }, withDocs: { embedder, index } });
    expect(res.hybrid && !("unavailable" in res.hybrid)).toBe(true);
    const hybrid = res.hybrid as Exclude<typeof res.hybrid, { unavailable: string } | undefined>;
    expect(hybrid.docQueries.n).toBe(1);
    const off = await runDocuments(data.snapshot, files, [], [], ["test"], BENCH_NOW, { unavailable: "no model" });
    expect(off.hybrid).toEqual({ unavailable: "no model" });
  }, 60_000);
});
