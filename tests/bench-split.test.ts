import { describe, expect, it } from "vitest";
import { DEV_PERCENT, fnv1a, splitOf } from "../bench/split.ts";

describe("bench split", () => {
  it("hashes the way the line ids do (FNV-1a over UTF-8)", () => {
    // Published FNV-1a 32-bit test vectors.
    expect(fnv1a("")).toBe(0x811c9dc5);
    expect(fnv1a("a")).toBe(0xe40c292c);
    expect(fnv1a("foobar")).toBe(0xbf9cf968);
  });

  it("is a pure function of the id", () => {
    const ids = Array.from({ length: 200 }, (_, i) => `q-${i}`);
    const first = ids.map(splitOf);
    expect(ids.map(splitOf)).toEqual(first);
    // Reversing the order of the list changes nothing about any single id.
    expect([...ids].reverse().map(splitOf).reverse()).toEqual(first);
  });

  it("puts about 30% of ids in dev", () => {
    const ids = Array.from({ length: 5000 }, (_, i) => `retrieval-${String(i).padStart(4, "0")}`);
    const dev = ids.filter((id) => splitOf(id) === "dev").length;
    expect(dev / ids.length).toBeGreaterThan(DEV_PERCENT / 100 - 0.03);
    expect(dev / ids.length).toBeLessThan(DEV_PERCENT / 100 + 0.03);
  });

  it("only ever returns dev or test", () => {
    for (const id of ["", "x", "ünïcode-id", "a".repeat(500)]) expect(["dev", "test"]).toContain(splitOf(id));
  });
});
