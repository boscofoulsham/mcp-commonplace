import { describe, expect, it } from "vitest";
import { buildCorpus, DENSE_SHARE, DenseRetriever, MAX_ALSO, passageText, searchMemory, V2_PIPELINE, type SearchOutcome } from "../src/core/retrieval/index.ts";
import { PHRASE_BOOST } from "../src/core/retrieval/bm25.ts";
import { tokenise } from "../src/core/search.ts";
import {
  MemoryError,
  type EmbedKind,
  type Embedder,
  type RetrievalDeps,
  type RetrievalDoc,
  type RetrievalQuery,
  type Reranker,
  type Snapshot,
  type VectorIndex,
  type VectorRecord,
} from "../src/core/types.ts";

const now = new Date("2026-12-09T10:00:00Z");
const DIMS = 256;

/** Bag-of-words hashed vectors, with a few synonyms folded together so "cost" can find "price". */
class FakeEmbedder implements Embedder {
  readonly model = "test/bag-of-words";
  readonly dimensions = DIMS;
  calls: { texts: string[]; kind: EmbedKind }[] = [];
  private static readonly SYNONYMS: Record<string, string> = { cost: "price", fee: "price", release: "launch" };

  async embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]> {
    this.calls.push({ texts, kind });
    return texts.map((t) => {
      const v = new Float32Array(DIMS);
      for (const tok of tokenise(t)) {
        const word = FakeEmbedder.SYNONYMS[tok] ?? tok;
        let h = 2166136261;
        for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 16777619);
        v[(h >>> 0) % DIMS]! += 1;
      }
      const norm = Math.hypot(...v);
      return norm > 0 ? v.map((x) => x / norm) : v;
    });
  }
}

/** Exact cosine search over every stored vector; ties broken by id for determinism. */
class BruteForceIndex implements VectorIndex {
  readonly records = new Map<string, VectorRecord>();
  readonly topKs: number[] = [];

  async upsert(records: VectorRecord[]): Promise<void> {
    for (const r of records) this.records.set(r.id, r);
  }
  async deleteByIds(ids: string[]): Promise<void> {
    for (const id of ids) this.records.delete(id);
  }
  async query(vector: Float32Array, topK: number, filter?: { pathPrefix?: string }) {
    this.topKs.push(topK);
    return [...this.records.values()]
      .filter((r) => !filter?.pathPrefix || r.metadata.path.startsWith(filter.pathPrefix))
      .map((r) => ({ id: r.id, docId: r.metadata.docId, score: r.values.reduce((s, x, i) => s + x * vector[i]!, 0) }))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
      .slice(0, topK);
  }
  async idsForPath(path: string): Promise<string[]> {
    return [...this.records.values()].filter((r) => r.metadata.path === path).map((r) => r.id);
  }
}

async function indexDocs(embedder: Embedder, index: VectorIndex, docs: RetrievalDoc[]): Promise<void> {
  const vectors = await embedder.embed(docs.map(passageText), "passage");
  await index.upsert(
    docs.map((d, i) => ({
      id: `${d.id}@${d.version}`,
      values: vectors[i]!,
      metadata: { path: d.path, docId: d.id, version: d.version, contentHash: d.text },
    })),
  );
}

const fact = (tag: string, text: string, meta = "") => `- [${tag}] ${text} <!-- by:claude at:2026-12-01${meta ? ` ${meta}` : ""} -->`;

const FILES: Record<string, string> = {
  "areas/snoozly.md": [
    "---",
    "name: snoozly",
    "description: Snoozly, a fictional bedtime-routine app.",
    "aliases: [Dozey]",
    "updated: 2026-12-05",
    "---",
    fact("stated", "Price is four pounds a month."),
    fact("inferred", "Beta users prefer evening reminders."),
    fact("stated", "Launch date is 3 March 2027.", "id:L00000001 key:snoozly.launch until:2026-12-09 superseded_by:L00000002"),
    fact("stated", "Launch date is 14 April 2027.", "id:L00000002 key:snoozly.launch from:2026-12-09 supersedes:L00000001"),
    fact("observed", "Android build crashes on start."),
  ].join("\n"),
  "people/alex-example.md": `---\nname: Alex Example\ndescription: Alex Example, a fictional founder.\n---\n${fact("stated", "Alex Example prefers morning meetings.")}\n`,
  "topics/marketing.md": `---\nname: marketing\ndescription: Marketing notes.\n---\n${fact("stated", "Evening reminder copy drafted for the beta launch.")}\n`,
};

function snapshotOf(files: Record<string, string>, head = "search"): Snapshot {
  return { head, files: Object.entries(files).map(([path, content]) => ({ path, content, version: `sha-${path.length}` })) };
}

const SNAP = snapshotOf(FILES);
const q = (text: string, over: Partial<RetrievalQuery> = {}): RetrievalQuery => ({ text, limit: 10, now, ...over });
const texts = (o: SearchOutcome) => o.results.map((r) => r.doc.text);

async function hybridDeps(snapshot = SNAP): Promise<{ deps: RetrievalDeps; embedder: FakeEmbedder; index: BruteForceIndex }> {
  const embedder = new FakeEmbedder();
  const index = new BruteForceIndex();
  await indexDocs(embedder, index, buildCorpus(snapshot, now));
  embedder.calls = [];
  return { deps: { embedder, index }, embedder, index };
}

describe("searchMemory modes", () => {
  it("is lexical by default without an embedder", async () => {
    const out = await searchMemory(SNAP, q("evening reminders"), undefined);
    expect(out).toMatchObject({ mode: "lexical", channels: ["lexical"] });
    expect(out.degraded).toBeUndefined();
    expect(texts(out).slice(0, 2).sort()).toEqual(["Beta users prefer evening reminders.", "Evening reminder copy drafted for the beta launch."]);
    expect(out.results.every((r) => r.channels.dense === undefined)).toBe(true);
  });

  it("is hybrid by default with an embedder and index, and dense finds what words miss", async () => {
    const { deps, embedder } = await hybridDeps();
    const out = await searchMemory(SNAP, q("cost"), deps);
    expect(out).toMatchObject({ mode: "hybrid", channels: ["lexical", "dense"] });
    expect(out.results[0]!.doc.text).toBe("Price is four pounds a month.");
    expect(out.results[0]!.channels.lexical).toBeUndefined();
    expect(out.results[0]!.channels.dense?.rank).toBe(1);
    expect(embedder.calls).toEqual([{ texts: ["cost"], kind: "query" }]);
  });

  it("records both channels when both find a doc", async () => {
    const { deps } = await hybridDeps();
    const out = await searchMemory(SNAP, q("android build"), deps);
    expect(out.results[0]!.doc.text).toBe("Android build crashes on start.");
    expect(out.results[0]!.channels).toMatchObject({ lexical: { rank: 1 }, dense: { rank: 1 } });
    const { lexical, dense } = out.results[0]!.channels;
    // Both query words are in the line, so its lexical part is most of the most it could be.
    expect(out.results[0]!.fused).toBeGreaterThan(DENSE_SHARE * dense!.score);
    expect(out.results[0]!.fused).toBeLessThanOrEqual(DENSE_SHARE * dense!.score + (1 - DENSE_SHARE) * PHRASE_BOOST);
    expect(lexical!.score).toBeGreaterThan(0);
    const v2 = await searchMemory(SNAP, q("android build"), deps, V2_PIPELINE);
    expect(v2.results[0]!.fused).toBeCloseTo(2 / 61, 12);
    expect(out.results[0]!.doc.tag).toBe("observed");
  });

  it("runs dense alone when asked", async () => {
    const { deps } = await hybridDeps();
    const out = await searchMemory(SNAP, q("android build"), deps, { mode: "dense" });
    expect(out).toMatchObject({ mode: "dense", channels: ["dense"] });
    expect(out.results.every((r) => r.channels.lexical === undefined)).toBe(true);
  });

  it("falls back to lexical, with a reason, when hybrid or dense is asked for without an embedder", async () => {
    const lexical = await searchMemory(SNAP, q("evening reminders"), undefined);
    for (const mode of ["hybrid", "dense"] as const) {
      const out = await searchMemory(SNAP, q("evening reminders"), { reranker: undefined }, { mode });
      expect(out.mode).toBe("lexical");
      expect(out.channels).toEqual(["lexical"]);
      expect(out.degraded).toMatch(/no(ne)? .*configured.*lexical/i);
      expect(texts(out)).toEqual(texts(lexical));
    }
    const noIndex = await searchMemory(SNAP, q("x"), { embedder: new FakeEmbedder() }, { mode: "hybrid" });
    expect(noIndex.degraded).toMatch(/Hybrid search needs an embedder and a vector index/);
  });

  it("skips pruning in hybrid, so fusion sees every lexical match", async () => {
    const lines = [
      ...Array.from({ length: 6 }, (_, i) => fact("stated", `Snoozly launch plan step ${i} for the beta.`)),
      ...Array.from({ length: 20 }, (_, i) => fact("stated", `Plan number ${i} for something else entirely, a long line about many unrelated things.`)),
    ];
    const snap = snapshotOf({ "topics/plans.md": lines.join("\n") }, "prune");
    const { deps } = await hybridDeps(snap);
    const opts = { candidateK: 100 };
    const lexical = await searchMemory(snap, q("snoozly launch beta plan", { limit: 100 }), undefined, opts);
    const hybrid = await searchMemory(snap, q("snoozly launch beta plan", { limit: 100 }), deps, opts);
    const lexicalInHybrid = hybrid.results.filter((r) => r.channels.lexical && !r.doc.fileLevel).length;
    expect(lexical.results.length).toBeLessThan(26);
    expect(lexicalInHybrid).toBe(26);
  });
});

describe("searchMemory degradation", () => {
  it("falls back to lexical when the embedder throws, synchronously or not", async () => {
    const lexical = await searchMemory(SNAP, q("evening reminders"), undefined);
    const { index } = await hybridDeps();
    const failing: Embedder[] = [
      { model: "x", dimensions: DIMS, embed: async () => Promise.reject(new Error("AI binding down")) },
      {
        model: "x",
        dimensions: DIMS,
        embed: () => {
          throw new Error("boom");
        },
      },
      { model: "x", dimensions: DIMS, embed: async () => [new Float32Array(3)] },
      { model: "x", dimensions: DIMS, embed: async () => [] },
    ];
    for (const embedder of failing) {
      const out = await searchMemory(SNAP, q("evening reminders"), { embedder, index });
      expect(out.mode).toBe("lexical");
      expect(out.channels).toEqual(["lexical"]);
      expect(out.degraded).toMatch(/Semantic search failed/);
      expect(out.degraded).not.toMatch(/AI binding down|boom/);
      expect(texts(out)).toEqual(texts(lexical));
    }
  });

  it("falls back to lexical when the vector index throws, even in dense mode", async () => {
    const index: VectorIndex = {
      upsert: async () => undefined,
      deleteByIds: async () => undefined,
      idsForPath: async () => [],
      query: async () => {
        throw new Error("Vectorize unavailable");
      },
    };
    const out = await searchMemory(SNAP, q("android"), { embedder: new FakeEmbedder(), index }, { mode: "dense" });
    expect(out).toMatchObject({ mode: "lexical", channels: ["lexical"] });
    expect(texts(out)).toEqual(["Android build crashes on start."]);
  });

  it("only throws for an invalid as_of", async () => {
    await expect(searchMemory(SNAP, q("x", { asOf: "next week" }), undefined)).rejects.toBeInstanceOf(MemoryError);
  });
});

describe("DenseRetriever", () => {
  it("skips hits for docs not in the corpus and over-fetches to make up for them", async () => {
    const embedder = new FakeEmbedder();
    const index = new BruteForceIndex();
    const docs = buildCorpus(SNAP, now);
    await indexDocs(embedder, index, docs);
    const [vec] = await embedder.embed(["android build crashes"], "passage");
    // Three stale entries that match the query perfectly but point at lines that no longer exist.
    await index.upsert([1, 2, 3].map((i) => ({ id: `areas/gone.md#L${i}@old`, values: vec!, metadata: { path: "areas/gone.md", docId: `areas/gone.md#L${i}`, version: "old", contentHash: "x" } })));
    const out = await new DenseRetriever(embedder, index).retrieve("android build crashes", docs, 2);
    expect(index.topKs).toEqual([6]);
    expect(out).toHaveLength(2);
    expect(out[0]!.doc.text).toBe("Android build crashes on start.");
    expect(out.every((r) => docs.includes(r.doc))).toBe(true);
  });

  it("counts a doc indexed under two versions once, and passes the path prefix", async () => {
    const embedder = new FakeEmbedder();
    const index = new BruteForceIndex();
    const docs = buildCorpus(SNAP, now);
    await indexDocs(embedder, index, docs);
    const target = docs.find((d) => d.text.startsWith("Android"))!;
    await index.upsert([{ ...index.records.get(`${target.id}@${target.version}`)!, id: `${target.id}@older` }]);
    const out = await new DenseRetriever(embedder, index).retrieve("android", docs, 10);
    expect(out.filter((r) => r.doc.id === target.id)).toHaveLength(1);
    const scoped = await new DenseRetriever(embedder, index, { pathPrefix: "people/" }).retrieve("android", docs, 10);
    expect(scoped.every((r) => r.doc.path.startsWith("people/"))).toBe(true);
  });

  it("returns nothing for an empty query, empty corpus or k of 0 without calling the embedder", async () => {
    const embedder = new FakeEmbedder();
    const dense = new DenseRetriever(embedder, new BruteForceIndex());
    const docs = buildCorpus(SNAP, now);
    expect(await dense.retrieve("  ", docs, 5)).toEqual([]);
    expect(await dense.retrieve("x", [], 5)).toEqual([]);
    expect(await dense.retrieve("x", docs, 0)).toEqual([]);
    expect(embedder.calls).toEqual([]);
  });
});

describe("searchMemory rerank", () => {
  /** Scores by position, reversed: the last text gets the highest score. */
  class ReversingReranker implements Reranker {
    readonly model = "test/reverse";
    seen: string[][] = [];
    async rerank(_query: string, texts: string[]): Promise<number[]> {
      this.seen.push(texts);
      return texts.map((_, i) => i);
    }
  }

  it("reorders the head by rerank score and keeps it above the tail", async () => {
    const base = await searchMemory(SNAP, q("evening beta reminders launch", { limit: 10 }), undefined, { mode: "lexical" });
    expect(base.results.length).toBeGreaterThanOrEqual(3);
    const reranker = new ReversingReranker();
    const out = await searchMemory(SNAP, q("evening beta reminders launch", { limit: 10 }), { reranker }, { rerankTopN: 2, rerankShare: 1 });
    expect(out.channels).toEqual(["lexical", "rerank"]);
    expect(texts(out).slice(0, 2)).toEqual([texts(base)[1], texts(base)[0]]);
    expect(texts(out).slice(2)).toEqual(texts(base).slice(2));
    expect(out.results[0]!.channels.rerank).toEqual({ rank: 1, score: 1 });
    expect(out.results[2]!.channels.rerank).toBeUndefined();
    expect(reranker.seen[0]![0]).toMatch(/^(snoozly|marketing): /);
  });

  it("weighs the reranker and the fused order equally by default, and reads the description", async () => {
    const reranker = new ReversingReranker();
    const query = q("evening beta reminders launch", { limit: 10 });
    const base = await searchMemory(SNAP, query, undefined);
    const out = await searchMemory(SNAP, query, { reranker }, { rerankTopN: 2 });
    // Two lines, opposite opinions: a tie, which the fused score settles.
    expect(texts(out)).toEqual(texts(base));
    expect(out.results[0]!.channels.rerank).toEqual({ rank: 2, score: 0 });
    expect(reranker.seen[0]!.some((t) => /\((?:Snoozly, a fictional bedtime-routine app|Marketing notes)\.\)/.test(t))).toBe(true);
  });

  it("breaks equal rerank scores by fused score", async () => {
    // With the ranking features switched off, only the rerank and fused order remain to compare.
    const ranking = { provenance: { stated: 0, observed: 0, inferred: 0, untagged: 0 }, recencyMax: 0, recencyHalfLifeDays: 1, stalePenalty: 0 };
    const base = await searchMemory(SNAP, q("evening beta reminders launch"), undefined, { ranking });
    const flat: Reranker = { model: "flat", rerank: async (_q, t) => t.map(() => 0.5) };
    const out = await searchMemory(SNAP, q("evening beta reminders launch"), { reranker: flat }, { ranking });
    expect(texts(out)).toEqual(texts(base));
    expect(out.results.map((r) => r.fused)).toEqual(base.results.map((r) => r.fused));
  });

  it("keeps the fused order, with a reason, when the reranker fails or misbehaves", async () => {
    const base = await searchMemory(SNAP, q("evening beta reminders launch"), undefined);
    const bad: Reranker[] = [
      { model: "x", rerank: async () => Promise.reject(new Error("down")) },
      { model: "x", rerank: async () => [1] },
      { model: "x", rerank: async (_q, t) => t.map(() => Number.NaN) },
    ];
    for (const reranker of bad) {
      const out = await searchMemory(SNAP, q("evening beta reminders launch"), { reranker });
      expect(out.channels).toEqual(["lexical"]);
      expect(out.degraded).toMatch(/reranker failed/);
      expect(texts(out)).toEqual(texts(base));
    }
  });

  it("skips rerank when rerankTopN is 0 or nothing matched", async () => {
    const reranker = new ReversingReranker();
    expect((await searchMemory(SNAP, q("evening"), { reranker }, { rerankTopN: 0 })).channels).toEqual(["lexical"]);
    expect((await searchMemory(SNAP, q("zebra"), { reranker })).results).toEqual([]);
    expect(reranker.seen).toEqual([]);
  });
});

describe("searchMemory with other phrasings", () => {
  it("finds a line that only another phrasing matches, lexical and hybrid", async () => {
    const plain = await searchMemory(SNAP, q("does it fall over on phones?"), undefined);
    expect(texts(plain)).not.toContain("Android build crashes on start.");
    const lexical = await searchMemory(SNAP, q("does it fall over on phones?"), undefined, { also: ["android crash"] });
    expect(texts(lexical)[0]).toBe("Android build crashes on start.");
    const { deps, embedder } = await hybridDeps();
    const hybrid = await searchMemory(SNAP, q("does it fall over on phones?"), deps, { also: ["android crash", "android build crashes"] });
    expect(texts(hybrid)[0]).toBe("Android build crashes on start.");
    // One embedding call for all phrasings.
    expect(embedder.calls).toEqual([{ texts: ["does it fall over on phones?", "android crash", "android build crashes"], kind: "query" }]);
  });

  it("drops blanks and repeats, and stops at the limit", async () => {
    const { deps, embedder } = await hybridDeps();
    await searchMemory(SNAP, q("price"), deps, { also: [" ", "PRICE", "cost", " Cost ", ...Array.from({ length: 9 }, (_, i) => `fee ${i}`)] });
    expect(embedder.calls[0]!.texts).toHaveLength(1 + MAX_ALSO);
    expect(embedder.calls[0]!.texts.slice(0, 3)).toEqual(["price", "cost", "fee 0"]);
    const plain = await searchMemory(SNAP, q("price"), undefined);
    expect((await searchMemory(SNAP, q("price"), undefined, { also: ["", "price"] })).results).toEqual(plain.results);
  });
});

describe("searchMemory with unmarked updates", () => {
  const line = (text: string, at: string, meta = "") => `- [stated] ${text} <!-- by:claude at:${at}${meta} -->`;
  const PRICES = snapshotOf(
    {
      "areas/shop.md": [
        "---\nname: shop\ndescription: Shop notes.\n---",
        line("The pillow price is 29 pounds.", "2026-01-10"),
        line("The pillow price is 31 pounds.", "2026-05-10"),
        line("The pillow price is 35 pounds.", "2026-09-10"),
        line("The wholesale pillow price is 14 pounds.", "2026-02-10"),
      ].join("\n"),
    },
    "prices",
  );

  const KEYED = snapshotOf(
    {
      "areas/shop.md": [
        "---\nname: shop\ndescription: Shop notes.\n---",
        line("The pillow price is 29 pounds.", "2026-01-10", " key:pillow.price"),
        line("The pillow price is 31 pounds.", "2026-05-10", " key:pillow.price"),
        line("We sell pillows at 35 pounds.", "2026-09-10", " key:pillow.price"),
        line("The wholesale pillow price is 14 pounds.", "2026-02-10"),
      ].join("\n"),
    },
    "keyed",
  );
  const all = { ...q("pillow price"), limit: 10 };

  it("leaves every line in its ranked place and only adds notes", async () => {
    const flat = await searchMemory(PRICES, all, undefined, { relateLines: false });
    const out = await searchMemory(PRICES, all, undefined);
    expect(out.results.map(({ compareWith: _c, ...r }) => r)).toEqual(flat.results);
    expect(flat.results.every((r) => r.compareWith === undefined && r.olderSameKey === undefined)).toBe(true);
    const notes = Object.fromEntries(out.results.map((r) => [r.doc.text.match(/\d+/)![0], r.compareWith?.map((c) => `${c.age} ${c.doc.text.match(/\d+/)![0]}`)]));
    expect(notes).toEqual({ 29: ["newer 35"], 31: ["newer 35"], 35: ["older 31", "older 29"], 14: undefined });
  });

  it("folds one key in one file under the newest, which takes the best place, and loses no line", async () => {
    const flat = await searchMemory(KEYED, all, undefined, { relateLines: false });
    const out = await searchMemory(KEYED, all, undefined);
    expect(texts(flat)[0]).not.toContain("35");
    expect(texts(out)[0]).toContain("35");
    expect(out.results[0]!.olderSameKey?.map((o) => o.doc.text).sort()).toEqual(["The pillow price is 29 pounds.", "The pillow price is 31 pounds."]);
    const ids = out.results.flatMap((r) => [r.doc.id, ...(r.olderSameKey ?? []).map((o) => o.doc.id)]);
    expect(ids.sort()).toEqual(flat.results.map((r) => r.doc.id).sort());
  });

  it("only compares lines live on as_of", async () => {
    const out = await searchMemory(PRICES, { ...all, asOf: "2026-06-01" }, undefined);
    expect(out.results.find((r) => r.doc.text.includes("31"))!.compareWith?.map((c) => c.doc.text)).toEqual(["The pillow price is 29 pounds."]);
    const history = await searchMemory(SNAP, q("launch date", { includeHistory: true }), undefined);
    expect(history.results.every((r) => r.compareWith === undefined && r.olderSameKey === undefined)).toBe(true);
  });
});

describe("searchMemory filtering, limits and determinism", () => {
  it("hides superseded lines unless asked, and answers as of a past date", async () => {
    const current = await searchMemory(SNAP, q("launch date"), undefined);
    expect(texts(current)).toContain("Launch date is 14 April 2027.");
    expect(texts(current)).not.toContain("Launch date is 3 March 2027.");
    const past = await searchMemory(SNAP, q("launch date", { asOf: "2026-12-01" }), undefined);
    expect(texts(past)).toContain("Launch date is 3 March 2027.");
    expect(texts(past)).not.toContain("Launch date is 14 April 2027.");
    const all = await searchMemory(SNAP, q("launch date", { includeHistory: true }), undefined);
    expect(texts(all)).toEqual(expect.arrayContaining(["Launch date is 3 March 2027.", "Launch date is 14 April 2027."]));
  });

  it("keeps superseded lines out of the dense channel too", async () => {
    const { deps } = await hybridDeps();
    const out = await searchMemory(SNAP, q("release date"), deps);
    expect(texts(out)).not.toContain("Launch date is 3 March 2027.");
    expect(texts(out)[0]).toBe("Launch date is 14 April 2027.");
  });

  it("honours the prefix in both channels", async () => {
    const { deps } = await hybridDeps();
    const out = await searchMemory(SNAP, q("evening reminders", { prefix: "topics/" }), deps);
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.results.every((r) => r.doc.path.startsWith("topics/"))).toBe(true);
  });

  it("truncates to the limit and returns nothing for an empty query", async () => {
    expect((await searchMemory(SNAP, q("evening beta launch", { limit: 1 }), undefined)).results).toHaveLength(1);
    const empty = await searchMemory(SNAP, q("   "), undefined);
    expect(empty).toEqual({ results: [], mode: "lexical", channels: [] });
  });

  it("gives the same order every time, whatever the file order", async () => {
    const { deps } = await hybridDeps();
    const reversed = snapshotOf(Object.fromEntries(Object.entries(FILES).reverse()), "search-reversed");
    const runs = await Promise.all([
      searchMemory(SNAP, q("evening beta reminders launch price"), deps),
      searchMemory(SNAP, q("evening beta reminders launch price"), deps),
      searchMemory(reversed, q("evening beta reminders launch price"), deps),
    ]);
    const ids = runs.map((r) => r.results.map((x) => x.doc.id));
    expect(ids[0]!.length).toBeGreaterThan(3);
    expect(ids[1]).toEqual(ids[0]);
    expect(ids[2]).toEqual(ids[0]);
    expect(runs[0]!.results.map((r) => r.score)).toEqual(runs[2]!.results.map((r) => r.score));
  });

  it("applies the ranking features after fusion", async () => {
    const out = await searchMemory(SNAP, q("evening reminders"), undefined);
    expect(out.results.length).toBeGreaterThan(0);
    for (const r of out.results) {
      expect(r.fused).toBeDefined();
      expect(r.score).not.toBe(r.fused); // every doc here is tagged or dated, so its multiplier is not 1
    }
  });
});
