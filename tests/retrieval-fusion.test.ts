import { describe, expect, it } from "vitest";
import { applyRankingFeatures, ALSO_WEIGHT, DENSE_SHARE, featureMultiplier, RANKING, rrf, scoreFusion } from "../src/core/retrieval/index.ts";
import type { RetrievalDoc, ScoredDoc } from "../src/core/types.ts";

const now = new Date("2026-12-09T10:00:00Z");

function doc(id: string, over: Partial<RetrievalDoc> = {}): RetrievalDoc {
  const [path = "topics/a.md", lineId = "L00000000"] = id.split("#");
  return {
    id,
    path,
    line: 10,
    lineId,
    text: id,
    tag: "stated",
    stale: false,
    version: "v",
    fileName: "a",
    aliases: [],
    description: "",
    fileLevel: false,
    ...over,
  };
}

const item = (d: RetrievalDoc, score = 1) => ({ doc: d, score });

describe("scoreFusion", () => {
  const a = doc("topics/a.md#La", { line: 1 });
  const b = doc("topics/b.md#Lb", { line: 2 });
  const c = doc("topics/c.md#Lc", { line: 3 });

  it("keeps the line dense ranks first above one that is middling in both lists, where rrf does not", () => {
    const filler = Array.from({ length: 5 }, (_, i) => doc(`topics/f.md#Lf${i}`, { line: i }));
    const dense = [item(a, 0.8), ...filler.slice(0, 3).map((d) => item(d, 0.6)), item(b, 0.55)];
    const lexical = [...filler.slice(3).map((d) => item(d, 1)), item(b, 0.9)];
    expect(rrf([{ name: "lexical", items: lexical }, { name: "dense", items: dense }])[0]!.doc.id).toBe(b.id);
    expect(scoreFusion([{ lexical: { items: lexical, maxScore: 10 }, dense }])[0]!.doc.id).toBe(a.id);
  });

  it("matches hand-computed scores, giving a line dense left out its last score", () => {
    const out = scoreFusion([{ lexical: { items: [item(c, 5), item(a, 2)], maxScore: 10 }, dense: [item(a, 0.9), item(b, 0.5)] }]);
    const by = new Map(out.map((r) => [r.doc.id, r]));
    expect(by.get(a.id)!.score).toBeCloseTo(DENSE_SHARE * 0.9 + (1 - DENSE_SHARE) * 0.2, 12);
    expect(by.get(b.id)!.score).toBeCloseTo(DENSE_SHARE * 0.5, 12);
    expect(by.get(c.id)!.score).toBeCloseTo(DENSE_SHARE * 0.5 + (1 - DENSE_SHARE) * 0.5, 12);
    expect(by.get(a.id)!.channels).toEqual({ lexical: { rank: 2, score: 2 }, dense: { rank: 1, score: 0.9 } });
  });

  it("averages phrasings with the user's own words counting most", () => {
    const own = { dense: [item(a, 0.8), item(b, 0.4)] };
    const other = { dense: [item(b, 0.8), item(a, 0.4)] };
    const out = scoreFusion([own, other]);
    expect(out[0]!.doc.id).toBe(a.id);
    expect(out[0]!.score).toBeCloseTo((0.8 + ALSO_WEIGHT * 0.4) / (1 + ALSO_WEIGHT), 12);
  });

  it("copes with empty lists and refuses a share outside 0 to 1", () => {
    expect(scoreFusion([{ lexical: { items: [], maxScore: 0 }, dense: [] }])).toEqual([]);
    expect(() => scoreFusion([], 1.5)).toThrow(RangeError);
  });
});

describe("rrf", () => {
  const a = doc("topics/a.md#La", { line: 1 });
  const b = doc("topics/b.md#Lb", { line: 2 });
  const c = doc("topics/c.md#Lc", { line: 3 });

  it("matches hand-computed scores for k = 60", () => {
    const out = rrf([
      { name: "lexical", items: [item(a, 9), item(b, 5), item(c, 1)] },
      { name: "dense", items: [item(c, 0.9), item(a, 0.8)] },
    ]);
    // a: 1/61 + 1/62 = 0.0325225...; c: 1/63 + 1/61 = 0.0322664...; b: 1/62 = 0.0161290...
    expect(out.map((r) => r.doc.id)).toEqual([a.id, c.id, b.id]);
    expect(out[0]!.score).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(out[1]!.score).toBeCloseTo(1 / 63 + 1 / 61, 12);
    expect(out[2]!.score).toBeCloseTo(1 / 62, 12);
    expect(out[0]!.fused).toBe(out[0]!.score);
    expect(out[0]!.channels).toEqual({ lexical: { rank: 1, score: 9 }, dense: { rank: 2, score: 0.8 } });
    expect(out[2]!.channels).toEqual({ lexical: { rank: 2, score: 5 } });
  });

  it("uses the given k", () => {
    const out = rrf([{ name: "lexical", items: [item(a), item(b)] }], 0);
    expect(out.map((r) => r.score)).toEqual([1, 0.5]);
  });

  it("puts a single channel through the same formula", () => {
    const out = rrf([{ name: "dense", items: [item(b, 0.2), item(a, 0.1)] }]);
    expect(out.map((r) => [r.doc.id, r.score])).toEqual([
      [b.id, 1 / 61],
      [a.id, 1 / 62],
    ]);
  });

  it("counts a doc repeated within one list once, at its best rank", () => {
    const out = rrf([{ name: "lexical", items: [item(a), item(a), item(b)] }]);
    expect(out.map((r) => [r.doc.id, r.channels.lexical!.rank])).toEqual([
      [a.id, 1],
      [b.id, 2],
    ]);
  });

  it("breaks ties by path, then line, then id", () => {
    const x = doc("topics/z.md#L1", { line: 5 });
    const y = doc("topics/m.md#L2", { line: 9 });
    const z = doc("topics/m.md#L3", { line: 4 });
    const out = rrf([
      { name: "lexical", items: [item(x), item(y)] },
      { name: "dense", items: [item(z), item(x)] },
      { name: "rerank", items: [item(y), item(z)] },
    ]);
    // Every doc gets 1/61 + 1/62, so only the tie-break decides.
    expect(out.map((r) => r.doc.id)).toEqual([z.id, y.id, x.id]);
  });

  it("returns nothing for no lists and rejects a bad k", () => {
    expect(rrf([])).toEqual([]);
    expect(() => rrf([], -1)).toThrow(RangeError);
    expect(() => rrf([], Number.NaN)).toThrow(RangeError);
  });
});

function scored(d: RetrievalDoc, score: number): ScoredDoc {
  return { doc: d, score, fused: score, channels: { lexical: { rank: 1, score } } };
}

describe("applyRankingFeatures", () => {
  it("keeps the multiplier inside the documented bounds", () => {
    const today = new Date("2026-12-09T00:00:00Z");
    const best = featureMultiplier(scored(doc("topics/a.md#L1", { tag: "stated", at: "2026-12-09" }), 1), today);
    const worst = featureMultiplier(scored(doc("topics/a.md#L2", { tag: null, stale: true }), 1), today);
    expect(best).toBeCloseTo(1 + RANKING.provenance.stated + RANKING.recencyMax, 12);
    expect(worst).toBeCloseTo(1 - RANKING.stalePenalty, 12);
    expect(best / worst).toBeLessThan(1.05);
  });

  it("orders equal scores stated, observed, inferred, untagged", () => {
    const tags = [null, "inferred", "observed", "stated"] as const;
    const out = applyRankingFeatures(
      tags.map((t, i) => scored(doc(`topics/a.md#L${i}`, { tag: t, line: i }), 0.02)),
      { now },
    );
    expect(out.map((r) => r.doc.tag)).toEqual(["stated", "observed", "inferred", null]);
  });

  it("prefers the newer of two equal lines, measured to as_of", () => {
    const old = doc("topics/a.md#L1", { at: "2025-01-01", line: 1 });
    const fresh = doc("topics/a.md#L2", { at: "2026-12-01", line: 2 });
    expect(applyRankingFeatures([scored(old, 0.02), scored(fresh, 0.02)], { now })[0]!.doc.id).toBe(fresh.id);
    // Seen from early 2025, the 2026 line is in the future and gets the full bonus too, so the tie stands.
    const past = applyRankingFeatures([scored(old, 0.02), scored(fresh, 0.02)], { now, asOf: "2025-01-01" });
    expect(past[0]!.score).toBeCloseTo(past[1]!.score, 12);
  });

  it("falls back to the file's updated date for recency", () => {
    const undated = doc("topics/a.md#L1", { line: 1 });
    const updated = doc("topics/b.md#L2", { updated: "2026-12-08", line: 1 });
    expect(applyRankingFeatures([scored(undated, 0.02), scored(updated, 0.02)], { now })[0]!.doc.id).toBe(updated.id);
  });

  it("penalises stale lines", () => {
    const stale = doc("topics/a.md#L1", { stale: true, line: 1 });
    const fresh = doc("topics/b.md#L2", { line: 1 });
    expect(applyRankingFeatures([scored(stale, 0.02), scored(fresh, 0.02)], { now })[0]!.doc.id).toBe(fresh.id);
  });

  it("breaks a near tie but cannot overturn a clear gap", () => {
    const strong = doc("topics/a.md#L1", { tag: null, stale: true, at: "2024-01-01", line: 1 });
    const weak = doc("topics/b.md#L2", { tag: "stated", at: "2026-12-09", line: 1 });
    // Adjacent ranks in one channel (1/61 against 1/62): the features may reorder them.
    expect(applyRankingFeatures([scored(strong, 1 / 61), scored(weak, 1 / 62)], { now })[0]!.doc.id).toBe(weak.id);
    // Two channels agreeing against one, or a 5% gap: never.
    expect(applyRankingFeatures([scored(strong, 2 / 62), scored(weak, 1 / 61)], { now })[0]!.doc.id).toBe(strong.id);
    expect(applyRankingFeatures([scored(strong, 0.0105), scored(weak, 0.01)], { now })[0]!.doc.id).toBe(strong.id);
  });

  it("raises negative scores with a bonus rather than lowering them", () => {
    const out = applyRankingFeatures([scored(doc("topics/a.md#L1", { tag: "stated" }), -2)], { now });
    expect(out[0]!.score).toBeGreaterThan(-2);
    expect(out[0]!.fused).toBe(-2);
  });

  it("does not mutate its input and keeps fused", () => {
    const input = [scored(doc("topics/a.md#L1"), 0.02)];
    const out = applyRankingFeatures(input, { now });
    expect(input[0]!.score).toBe(0.02);
    expect(out[0]!.fused).toBe(0.02);
    expect(out[0]!.channels).not.toBe(input[0]!.channels);
  });

  it("accepts a tuning config and rejects one that could zero a score", () => {
    const zero = { provenance: { stated: 0, observed: 0, inferred: 0, untagged: 0 }, recencyMax: 0, recencyHalfLifeDays: 1, stalePenalty: 0 };
    const out = applyRankingFeatures([scored(doc("topics/a.md#L1", { stale: true }), 0.02)], { now, ranking: zero });
    expect(out[0]!.score).toBe(0.02);
    expect(() => applyRankingFeatures([], { now, ranking: { ...zero, stalePenalty: 1 } })).toThrow(RangeError);
  });
});
