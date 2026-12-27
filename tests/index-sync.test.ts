import { describe, expect, it } from "vitest";
import { InMemoryVectorIndex } from "../src/store/index/local.ts";
import { cacheKey, createOnWrite, desiredVectorIds, syncIndex, vectorId } from "../src/store/index/sync.ts";
import type { BatchingVectorIndex, EmbeddingCache } from "../src/store/index/sync.ts";
import { describedPassageText, passageText } from "../src/core/retrieval/index.ts";
import { contentHash, embeddingText, embeddingTextV2, normalise, queryText, QUERY_INSTRUCTION } from "../src/store/index/text.ts";
import { FakeEmbedder, makeDoc } from "./index-fakes.ts";

class MapCache implements EmbeddingCache {
  map = new Map<string, Float32Array>();
  get(key: string) {
    return this.map.get(key);
  }
  set(key: string, v: Float32Array) {
    this.map.set(key, v);
  }
}

describe("text helpers", () => {
  it("builds embedding text with file and section context", () => {
    expect(embeddingText(makeDoc("areas/snoozly.md", "L1", "Launches in March 2027."))).toBe("Snoozly: Launches in March 2027.");
    expect(embeddingText(makeDoc("areas/snoozly.md", "L1", "Launches.", { section: "Plans" }))).toBe("Snoozly > Plans: Launches.");
  });

  it("adds the file's description to its lines, but not a placeholder, and not to the file-level doc", () => {
    const described = makeDoc("areas/snoozly.md", "L1", "Launches.", { section: "Plans", description: "The sleep app; read for product questions." });
    expect(embeddingText(described)).toBe("Snoozly > Plans (The sleep app; read for product questions.): Launches.");
    expect(embeddingTextV2(described)).toBe("Snoozly > Plans: Launches.");
    expect(embeddingText({ ...described, description: "TODO: describe when to read this file" })).toBe("Snoozly > Plans: Launches.");
    expect(embeddingText({ ...described, description: "y".repeat(500) })).toBe(`Snoozly > Plans (${"y".repeat(200)}): Launches.`);
    expect(embeddingText({ ...described, fileLevel: true, section: undefined, text: "The sleep app." })).toBe("Snoozly: The sleep app.");
  });

  it("folds aliases into file-level docs only", () => {
    const aliases = ["the sleep app", "Snz"];
    expect(embeddingText(makeDoc("areas/snoozly.md", "file", "Sleep tracker.", { fileLevel: true, aliases }))).toBe(
      "Snoozly: Sleep tracker. (also known as the sleep app, Snz)",
    );
    expect(embeddingText(makeDoc("areas/snoozly.md", "L1", "Fact.", { aliases }))).toBe("Snoozly: Fact.");
  });

  it("names the project a file belongs to, unless its name already does, and leaves the v2 text alone", () => {
    const doc = makeDoc("projects/alpha/overview.md", "L1", "The budget is 900 pounds.", { fileName: "overview", section: "Money" });
    expect(embeddingText(doc)).toBe("alpha > overview > Money: The budget is 900 pounds.");
    expect(embeddingText({ ...doc, description: "Costs." })).toBe("alpha > overview > Money (Costs.): The budget is 900 pounds.");
    expect(embeddingText({ ...doc, fileName: "Alpha overview" })).toBe("Alpha overview > Money: The budget is 900 pounds.");
    expect(embeddingTextV2(doc)).toBe("overview > Money: The budget is 900 pounds.");
    // What the reranker reads.
    expect(describedPassageText({ ...doc, description: "Costs." })).toBe("alpha > overview > Money (Costs.): The budget is 900 pounds.");
    expect(describedPassageText(doc)).toBe("alpha > overview (Money): The budget is 900 pounds.");
    expect(passageText(doc)).toBe("overview (Money): The budget is 900 pounds.");
  });

  it("truncates very long text", () => {
    expect(embeddingText(makeDoc("a.md", "L1", "x".repeat(5000))).length).toBe(2000);
  });

  it("prefixes queries with the bge instruction", () => {
    expect(queryText("when?")).toBe(`${QUERY_INSTRUCTION}when?`);
    expect(QUERY_INSTRUCTION).toBe("Represent this sentence for searching relevant passages: ");
  });

  it("hashes with SHA-256 hex", async () => {
    expect(await contentHash("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await contentHash("é")).toHaveLength(64);
  });

  it("normalises to unit length and leaves zero vectors alone", () => {
    const v = normalise([3, 4]);
    expect(v[0]).toBeCloseTo(0.6);
    expect(v[1]).toBeCloseTo(0.8);
    expect(Array.from(normalise([0, 0]))).toEqual([0, 0]);
  });
});

describe("syncIndex", () => {
  const docs = [
    makeDoc("areas/snoozly.md", "L1", "Snoozly launches in March 2027."),
    makeDoc("areas/snoozly.md", "L2", "The team has three people."),
    makeDoc("people/alex.md", "L3", "Alex prefers tea.", { fileName: "Alex" }),
  ];

  it("embeds everything into an empty index, with metadata", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    expect(await syncIndex(docs, embedder, index)).toEqual({ embedded: 3, reused: 0, deleted: 0, pending: 0 });
    expect(index.size).toBe(3);
    const ids = await index.idsForPath("areas/snoozly.md");
    const hash = await contentHash(embeddingText(docs[0]!));
    expect(ids).toContain(vectorId(docs[0]!, hash));
    expect(embedder.calls.every((c) => c.kind === "passage")).toBe(true);
  });

  it("skips unchanged docs on a second run", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    await syncIndex(docs, embedder, index);
    embedder.calls = [];
    expect(await syncIndex(docs, embedder, index)).toEqual({ embedded: 0, reused: 3, deleted: 0, pending: 0 });
    expect(embedder.calls).toEqual([]);
  });

  it("re-embeds only a changed line and deletes the old vector", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    await syncIndex(docs, embedder, index);
    embedder.calls = [];
    const edited = [docs[0]!, makeDoc("areas/snoozly.md", "L9", "The team has four people."), docs[2]!];
    expect(await syncIndex(edited, embedder, index)).toEqual({ embedded: 1, reused: 2, deleted: 1, pending: 0 });
    expect(embedder.embeddedTexts).toEqual(["Snoozly: The team has four people."]);
    expect(index.size).toBe(3);
  });

  it("re-embeds when only the context changes (same doc id, new text)", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    await syncIndex([docs[0]!], embedder, index);
    const renamed = { ...docs[0]!, fileName: "Snoozly app" };
    expect(await syncIndex([renamed], embedder, index)).toEqual({ embedded: 1, reused: 0, deleted: 1, pending: 0 });
    expect(index.size).toBe(1);
  });

  it("does not re-embed when only the file version changes", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    await syncIndex(docs, embedder, index);
    const bumped = docs.map((d) => ({ ...d, version: "v2", line: d.line + 1 }));
    expect(await syncIndex(bumped, embedder, index)).toEqual({ embedded: 0, reused: 3, deleted: 0, pending: 0 });
  });

  it("deletes vectors of removed lines and of whole paths named in knownPaths", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    await syncIndex(docs, embedder, index);
    const result = await syncIndex([docs[0]!], embedder, index, { knownPaths: ["people/alex.md", "areas/snoozly.md"] });
    expect(result).toEqual({ embedded: 0, reused: 1, deleted: 2, pending: 0 });
    expect(await index.idsForPath("people/alex.md")).toEqual([]);
    expect(index.size).toBe(1);
  });

  it("leaves paths it was not told about alone", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    await syncIndex(docs, embedder, index);
    await syncIndex([docs[0]!], embedder, index);
    expect(await index.idsForPath("people/alex.md")).toHaveLength(1);
  });

  it("uses the cache: hits are not embedded, misses are stored", async () => {
    const cache = new MapCache();
    const first = new FakeEmbedder();
    await syncIndex(docs, first, new InMemoryVectorIndex(), { cache });
    expect(cache.map.size).toBe(3);
    const key = cacheKey("fake-bow", await contentHash(embeddingText(docs[0]!)));
    expect(cache.map.has(key)).toBe(true);

    const second = new FakeEmbedder();
    const fresh = new InMemoryVectorIndex();
    expect(await syncIndex(docs, second, fresh, { cache })).toEqual({ embedded: 0, reused: 3, deleted: 0, pending: 0 });
    expect(second.calls).toEqual([]);
    expect(fresh.size).toBe(3);
  });

  it("ignores a cached vector of the wrong size", async () => {
    const cache = new MapCache();
    cache.set(cacheKey("fake-bow", await contentHash(embeddingText(docs[0]!))), new Float32Array(3));
    const embedder = new FakeEmbedder();
    const result = await syncIndex([docs[0]!], embedder, new InMemoryVectorIndex(), { cache });
    expect(result.embedded).toBe(1);
  });

  it("embeds identical texts once and batches the rest", async () => {
    const embedder = new FakeEmbedder();
    const many = Array.from({ length: 5 }, (_, i) => makeDoc("areas/a.md", `L${i}`, `fact number ${i}`));
    const duplicate = makeDoc("areas/b.md", "L0", "fact number 0");
    await syncIndex([...many, duplicate], embedder, new InMemoryVectorIndex(), { batchSize: 2 });
    expect(embedder.calls.map((c) => c.texts.length)).toEqual([2, 2, 1]);
    expect(embedder.embeddedTexts.filter((t) => t === "Snoozly: fact number 0")).toHaveLength(1);
  });

  it("dry run reports what would change and touches nothing", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    expect(await syncIndex(docs, embedder, index, { dryRun: true })).toEqual({ embedded: 3, reused: 0, deleted: 0, pending: 0 });
    expect(embedder.calls).toEqual([]);
    expect(index.size).toBe(0);
  });

  it("surfaces embedder failures and a wrong vector count", async () => {
    const failing = { model: "x", dimensions: 2, embed: async () => { throw new Error("boom"); } };
    await expect(syncIndex(docs, failing, new InMemoryVectorIndex())).rejects.toThrow("boom");
    const short = { model: "x", dimensions: 2, embed: async () => [new Float32Array(2)] };
    await expect(syncIndex(docs, short, new InMemoryVectorIndex())).rejects.toThrow("1 vectors for 3 texts");
  });

  it("maxNew adds at most that many docs, keeps a partial path's stale vectors, and completes on later runs", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    const old = makeDoc("areas/a.md", "OLD", "an old fact that is going away");
    await syncIndex([old], embedder, index);
    const many = Array.from({ length: 5 }, (_, i) => makeDoc("areas/a.md", `L${i}`, `fact number ${i}`));

    expect(await syncIndex(many, embedder, index, { maxNew: 2, knownPaths: ["areas/a.md"] })).toEqual({ embedded: 2, reused: 0, deleted: 0, pending: 3 });
    expect(index.size).toBe(3); // the old vector stays until the path is complete
    expect(await syncIndex(many, embedder, index, { maxNew: 2 })).toEqual({ embedded: 2, reused: 2, deleted: 0, pending: 1 });
    expect(await syncIndex(many, embedder, index, { maxNew: 2 })).toEqual({ embedded: 1, reused: 4, deleted: 1, pending: 0 });
    expect(index.size).toBe(5);
    expect(await syncIndex(many, embedder, index, { maxNew: 0 })).toEqual({ embedded: 0, reused: 5, deleted: 0, pending: 0 });
  });

  it("maxNew 0 still deletes for paths with nothing missing, and is deterministic in path order", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    await syncIndex(docs, embedder, index);
    const result = await syncIndex([makeDoc("areas/new.md", "L1", "brand new")], embedder, index, { maxNew: 0, knownPaths: ["people/alex.md"] });
    expect(result).toEqual({ embedded: 0, reused: 0, deleted: 1, pending: 1 });
    expect(await index.idsForPath("people/alex.md")).toEqual([]);

    const b = Array.from({ length: 3 }, (_, i) => makeDoc("areas/b.md", `L${i}`, `b fact ${i}`));
    const c = Array.from({ length: 3 }, (_, i) => makeDoc("areas/c.md", `L${i}`, `c fact ${i}`));
    const fresh = new InMemoryVectorIndex();
    await syncIndex([...b, ...c], new FakeEmbedder(), fresh, { maxNew: 4 });
    expect(await fresh.idsForPath("areas/b.md")).toHaveLength(3);
    expect(await fresh.idsForPath("areas/c.md")).toHaveLength(1);
  });

  it("runs the writes of a sync inside the index's batch when it has one", async () => {
    const inner = new InMemoryVectorIndex();
    const events: string[] = [];
    const batching: BatchingVectorIndex = {
      upsert: async (r) => {
        events.push("upsert");
        await inner.upsert(r);
      },
      deleteByIds: async (ids) => {
        events.push("delete");
        await inner.deleteByIds(ids);
      },
      query: (v, k, f) => inner.query(v, k, f),
      idsForPath: (p) => inner.idsForPath(p),
      unsureForPath: async () => [],
      batch: async (fn) => {
        events.push("begin");
        const out = await fn();
        events.push("end");
        return out;
      },
    };
    const embedder = new FakeEmbedder();
    await syncIndex(docs, embedder, batching);
    await syncIndex([docs[0]!, makeDoc("areas/snoozly.md", "L9", "changed"), docs[2]!], embedder, batching);
    expect(events).toEqual(["begin", "upsert", "end", "begin", "upsert", "delete", "end"]);
    events.length = 0;
    await syncIndex(docs, embedder, batching, { dryRun: true });
    expect(events).toEqual([]);
  });

  it("handles no docs", async () => {
    expect(await syncIndex([], new FakeEmbedder(), new InMemoryVectorIndex())).toEqual({ embedded: 0, reused: 0, deleted: 0, pending: 0 });
  });

  it("desiredVectorIds matches the ids that sync stores", async () => {
    const index = new InMemoryVectorIndex();
    await syncIndex(docs, new FakeEmbedder(), index);
    const stored = [...(await index.idsForPath("areas/snoozly.md")), ...(await index.idsForPath("people/alex.md"))];
    expect((await desiredVectorIds(docs)).sort()).toEqual(stored.sort());
  });
});

describe("createOnWrite", () => {
  const build = (path: string, content: string, version: string) =>
    content
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((text, i) => makeDoc(path, `L-${text}`, text, { version, line: i + 1 }));

  it("embeds only changed lines on an edit and removes vectors on delete", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    const onWrite = createOnWrite({ embedder, index }, build);

    await onWrite({ path: "areas/a.md", content: "one\ntwo", version: "v1" });
    expect(await index.idsForPath("areas/a.md")).toHaveLength(2);
    embedder.calls = [];

    await onWrite({ path: "areas/a.md", content: "one\ntwo\nthree", version: "v2" });
    expect(embedder.embeddedTexts).toEqual(["Snoozly: three"]);
    embedder.calls = [];

    await onWrite({ path: "areas/a.md", content: "one\nthree", version: "v3" });
    expect(embedder.calls).toEqual([]);
    expect(await index.idsForPath("areas/a.md")).toHaveLength(2);

    await onWrite({ path: "areas/a.md", content: null, version: null });
    expect(await index.idsForPath("areas/a.md")).toEqual([]);
    expect(index.size).toBe(0);
  });

  it("does not touch other files", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    const onWrite = createOnWrite({ embedder, index }, build);
    await onWrite({ path: "areas/a.md", content: "one", version: "v1" });
    await onWrite({ path: "areas/b.md", content: "two", version: "v1" });
    await onWrite({ path: "areas/a.md", content: null, version: null });
    expect(await index.idsForPath("areas/b.md")).toHaveLength(1);
  });

  it("passes batchSize and maxNew through", async () => {
    const embedder = new FakeEmbedder();
    const index = new InMemoryVectorIndex();
    const onWrite = createOnWrite({ embedder, index }, build, { batchSize: 2, maxNew: 3 });
    await onWrite({ path: "areas/a.md", content: "one\ntwo\nthree\nfour", version: "v1" });
    expect(embedder.calls.map((c) => c.texts.length)).toEqual([2, 1]);
    expect(await index.idsForPath("areas/a.md")).toHaveLength(3);
  });

  it("propagates embedder errors to the caller", async () => {
    const onWrite = createOnWrite(
      { embedder: { model: "x", dimensions: 2, embed: async () => { throw new Error("no model"); } }, index: new InMemoryVectorIndex() },
      build,
    );
    await expect(onWrite({ path: "areas/a.md", content: "one", version: "v1" })).rejects.toThrow("no model");
  });
});
