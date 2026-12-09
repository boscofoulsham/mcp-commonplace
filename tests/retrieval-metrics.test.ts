import { describe, expect, it } from "vitest";
import { mrr, ndcgAtK, recallAtK } from "../src/core/retrieval/metrics.ts";

const RETRIEVED = ["a", "b", "c", "d", "e", "f"];
const RELEVANT = ["b", "e", "x"];

describe("recallAtK", () => {
  it("matches hand-computed values", () => {
    expect(recallAtK(RETRIEVED, RELEVANT, 1)).toBe(0);
    expect(recallAtK(RETRIEVED, RELEVANT, 2)).toBeCloseTo(1 / 3, 12);
    expect(recallAtK(RETRIEVED, RELEVANT, 5)).toBeCloseTo(2 / 3, 12);
    expect(recallAtK(RETRIEVED, ["a"], 5)).toBe(1);
  });

  it("counts a repeated retrieved id once and ignores repeated gold ids", () => {
    expect(recallAtK(["b", "b", "b"], ["b", "e"], 3)).toBe(0.5);
    expect(recallAtK(["b"], ["b", "b"], 1)).toBe(1);
  });

  it("gives 0 for an empty gold set or empty results", () => {
    expect(recallAtK(RETRIEVED, [], 5)).toBe(0);
    expect(recallAtK([], RELEVANT, 5)).toBe(0);
  });

  it("rejects a k that is not a positive integer", () => {
    expect(() => recallAtK(RETRIEVED, RELEVANT, 0)).toThrow(RangeError);
    expect(() => recallAtK(RETRIEVED, RELEVANT, 2.5)).toThrow(RangeError);
  });
});

describe("mrr", () => {
  it("is the reciprocal rank of the first relevant result", () => {
    expect(mrr(RETRIEVED, RELEVANT)).toBe(0.5);
    expect(mrr(RETRIEVED, ["a"])).toBe(1);
    expect(mrr(RETRIEVED, ["f", "e"])).toBe(0.2);
  });

  it("is 0 when nothing relevant is retrieved, or nothing is relevant", () => {
    expect(mrr(RETRIEVED, ["x"])).toBe(0);
    expect(mrr([], ["x"])).toBe(0);
    expect(mrr(RETRIEVED, [])).toBe(0);
  });
});

describe("ndcgAtK", () => {
  it("matches a hand-computed value", () => {
    // DCG@5 = 1/log2(3) + 1/log2(6) = 0.6309298 + 0.3868528 = 1.0177826
    // IDCG over min(3, 5) = 3 places = 1 + 0.6309298 + 0.5 = 2.1309298
    expect(ndcgAtK(RETRIEVED, RELEVANT, 5)).toBeCloseTo(1.0177826 / 2.1309298, 6);
    expect(ndcgAtK(RETRIEVED, RELEVANT, 5)).toBeCloseTo(0.477624, 5);
  });

  it("is 1 for a perfect ranking, including when there are more relevant docs than k", () => {
    expect(ndcgAtK(["b", "e", "x"], RELEVANT, 10)).toBe(1);
    expect(ndcgAtK(["b", "e"], RELEVANT, 2)).toBe(1);
  });

  it("uses only the top k", () => {
    // Only "b" at rank 2 is inside k = 2: (1/log2(3)) / (1 + 1/log2(3)).
    expect(ndcgAtK(RETRIEVED, RELEVANT, 2)).toBeCloseTo(0.6309298 / 1.6309298, 6);
    expect(ndcgAtK(RETRIEVED, RELEVANT, 1)).toBe(0);
  });

  it("does not reward a repeated relevant id", () => {
    expect(ndcgAtK(["b", "b"], ["b", "e"], 2)).toBeCloseTo(1 / (1 + 0.6309298), 6);
  });

  it("gives 0 for an empty gold set and rejects a bad k", () => {
    expect(ndcgAtK(RETRIEVED, [], 10)).toBe(0);
    expect(() => ndcgAtK(RETRIEVED, RELEVANT, -1)).toThrow(RangeError);
  });
});
