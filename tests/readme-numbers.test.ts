// The README's headline retrieval table must match the committed benchmark run, so a rerun that
// changes a number cannot leave the README quietly out of date.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const latest = JSON.parse(readFileSync(new URL("../bench/results/latest.json", import.meta.url), "utf8")) as {
  retrieval: { systems: { system: string; splits: { test?: { overall: { recall5: number; mrr: number; ndcg10: number } } } }[] };
};

/** README row label prefix to benchmark system name. */
const ROWS: [string, string][] = [
  ["| v1: weighted token overlap", "v1"],
  ["| v2 lexical: BM25F", "bm25"],
  ["| v2 dense: bge-small-en-v1.5", "dense"],
  ["| v2 hybrid: BM25F + dense", "hybrid"],
  ["| v2 hybrid + rerank", "hybrid+rerank"],
];

function rowNumbers(prefix: string): number[] {
  const line = readme.split("\n").find((l) => l.startsWith(prefix));
  if (!line) throw new Error(`README has no row starting "${prefix}"`);
  return line
    .split("|")
    .slice(2, 5)
    .map((cell) => Number(cell.replace(/\*/g, "").trim()));
}

describe("README retrieval table", () => {
  it.each(ROWS)("%s matches bench/results/latest.json (test split)", (prefix, system) => {
    const entry = latest.retrieval.systems.find((s) => s.system === system);
    const test = entry?.splits.test?.overall;
    expect(test, `no test-split result for ${system}`).toBeDefined();
    const [recall5, mrr, ndcg10] = rowNumbers(prefix);
    const round = (x: number): number => Number(x.toFixed(3));
    expect([recall5, mrr, ndcg10]).toEqual([round(test!.recall5), round(test!.mrr), round(test!.ndcg10)]);
  });
});
