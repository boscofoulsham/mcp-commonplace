import { describe, expect, it } from "vitest";
import { isDirty } from "../bench/git.ts";

describe("isDirty", () => {
  it("is clean when nothing changed", () => {
    expect(isDirty("")).toBe(false);
  });
  it("ignores the results files the run itself rewrites", () => {
    expect(isDirty(" M bench/results/latest.md\n M bench/results/latest.json\n")).toBe(false);
  });
  it("flags a modified tracked file", () => {
    expect(isDirty(" M bench/results/latest.md\n M src/core/retrieval/search.ts\n")).toBe(true);
  });
  it("flags an untracked file, which is how an uncommitted module slipped into a run before", () => {
    expect(isDirty("?? src/store/index/local-rerank.ts\n")).toBe(true);
  });
});
