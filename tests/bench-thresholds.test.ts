import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { fmt, renderMarkdown, type BenchReport } from "../bench/report.ts";
import { evaluate, evaluateAll, exitCodeFor, lookup, renderOutcomes, parseThresholds, type Check } from "../bench/thresholds.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const row = { n: 4, recall5: 0.75, mrr: 0.5, ndcg10: 0.6 };
const report: BenchReport = {
  meta: {
    date: "2026-12-09T10:00:00.000Z",
    commit: null,
    embedder: "Xenova/bge-small-en-v1.5",
    node: "v22.23.5",
    clock: "2026-12-01T12:00:00.000Z",
    splits: ["test"],
    corpus: { files: 2, docs: 9 },
  },
  retrieval: {
    counts: { test: 4 },
    systems: [
      { system: "hybrid", splits: { test: { overall: row, byType: { exact: row }, missed: [] } } },
      { system: "hybrid+rerank", unavailable: "not available in Node (no local cross-encoder)", splits: {} },
    ],
  },
  stale: {
    counts: { test: { marked: 2, unmarked: 0, all: 2 } },
    systems: [
      {
        system: "hybrid",
        splits: {
          test: {
            marked: { n: 2, accuracyAt1: 1, currentInTop5: 1, staleLeakRate: 0 },
            unmarked: { n: 0, accuracyAt1: null, currentInTop5: null, staleLeakRate: null },
            all: { n: 2, accuracyAt1: 1, currentInTop5: 1, staleLeakRate: 0 },
          },
        },
      },
    ],
  },
  privacy: {
    n: 3, tp: 1, fp: 0, fn: 1, tn: 1, precision: 1, recall: 0.5,
    byCategory: { secret: { n: 2, refused: 1, recall: 0.5 } },
    missed: ["p2"], falsePositives: [],
    injection: { n: 2, refused: 2, rate: 1, missed: [] },
    notice: { checked: 5, withNotice: 5, rate: 1, missing: [] },
  },
  consolidate: {
    goldDuplicates: 2, goldConflicts: 1,
    variants: [
      { variant: "lexical", duplicates: { tp: 1, fp: 0, fn: 1, precision: 1, recall: 0.5 }, conflicts: { tp: 1, fp: 0, fn: 0, precision: 1, recall: 1 } },
      { variant: "embedding", unavailable: "the corpus was not embedded for this run" },
    ],
  },
  documents: {
    cap: 3,
    documents: { count: 1, files: 3 },
    facts: { test: { n: 4, without: 0.75, capped: 0.75, uncapped: 0.5, retention: 1, retentionUncapped: 0.667 } },
    docQueries: { n: 2, alone: 0, recall5: 1, recall5Uncapped: 1, missed: [] },
    topicQueries: { n: 2, alone: 1, recall5: 0.5, recall5Uncapped: 0, missed: ["t-2"] },
  },
};

describe("thresholds file", () => {
  it("rejects a check with both bounds, neither bound, an unknown key or a repeated id", () => {
    const base = { id: "a", kind: "floor", suite: "privacy", metric: "recall" };
    expect(() => parseThresholds({ checks: [{ ...base, min: 0.5, max: 0.9 }] })).toThrow(/exactly one of min and max/);
    expect(() => parseThresholds({ checks: [base] })).toThrow(/exactly one of min and max/);
    expect(() => parseThresholds({ checks: [{ ...base, min: 0.5, extra: 1 }] })).toThrow(/invalid thresholds/);
    expect(() => parseThresholds({ checks: [{ ...base, min: 0.5 }, { ...base, min: 0.6 }] })).toThrow(/unique/);
    expect(() => parseThresholds({ checks: [] })).toThrow(/invalid thresholds/);
    expect(() => parseThresholds({ checks: [{ id: "a", suite: "privacy", metric: "recall", min: 0.5 }] })).toThrow(/invalid thresholds/); // no kind
    expect(() => parseThresholds({ checks: [{ ...base, kind: "goal", min: 0.5 }] })).toThrow(/invalid thresholds/);
  });

  it("the committed file parses, and markscheme.yml has exactly one case per check", async () => {
    const t = parseThresholds(JSON.parse(await readFile(join(ROOT, "bench", "thresholds.json"), "utf8")));
    const suite = parse(await readFile(join(ROOT, "markscheme.yml"), "utf8")) as { cases: { id: string; input: string }[] };
    const checkIds = t.checks.map((c) => c.id).sort();
    expect(suite.cases.map((c) => c.id).sort()).toEqual(checkIds);
    for (const c of suite.cases) expect(c.input).toBe(c.id);
  });

  it("markscheme's threshold is floors / (floors + targets) rounded down to two decimals", async () => {
    const t = parseThresholds(JSON.parse(await readFile(join(ROOT, "bench", "thresholds.json"), "utf8")));
    const suite = parse(await readFile(join(ROOT, "markscheme.yml"), "utf8")) as { threshold: number };
    const floors = t.checks.filter((c) => c.kind === "floor").length;
    expect(floors).toBeGreaterThan(0);
    expect(t.checks.length - floors).toBeGreaterThan(0);
    expect(suite.threshold).toBe(Math.floor((floors / t.checks.length) * 100) / 100);
  });

  it("the unavailable-system target is present, so a missing reranker is shown rather than hidden", async () => {
    const t = parseThresholds(JSON.parse(await readFile(join(ROOT, "bench", "thresholds.json"), "utf8")));
    expect(t.checks.some((c) => c.kind === "target" && c.suite === "retrieval" && c.system === "hybrid+rerank")).toBe(true);
  });
});

describe("evaluate", () => {
  const retrieval: Check = { id: "r", kind: "floor", suite: "retrieval", system: "hybrid", split: "test", metric: "recall5", min: 0.7 };

  it("passes at and above a minimum, fails below", () => {
    expect(evaluate(report, retrieval)).toMatchObject({ status: "pass", value: 0.75 });
    expect(evaluate(report, { ...retrieval, min: 0.75 }).status).toBe("pass");
    expect(evaluate(report, { ...retrieval, min: 0.8 })).toMatchObject({ status: "fail", text: "r: 0.750 >= 0.8" });
  });

  it("handles maximums (leak rates)", () => {
    const leak: Check = { id: "l", kind: "floor", suite: "stale", system: "hybrid", split: "test", group: "marked", metric: "staleLeakRate", max: 0.2 };
    expect(evaluate(report, leak).status).toBe("pass");
    const worse = structuredClone(report);
    worse.stale!.systems[0]!.splits.test!.marked.staleLeakRate = 0.5;
    expect(evaluate(worse, leak)).toMatchObject({ status: "fail", text: "l: 0.500 <= 0.2" });
  });

  it("reports not_run, never a pass, for anything the report lacks", () => {
    expect(evaluate(report, { ...retrieval, system: "bm25" }).status).toBe("not_run");
    expect(evaluate(report, { ...retrieval, system: "hybrid+rerank" }).status).toBe("not_run");
    expect(evaluate(report, { ...retrieval, split: "dev" }).status).toBe("not_run");
    expect(evaluate({ meta: report.meta }, retrieval).status).toBe("not_run");
    const unmarked: Check = { id: "u", kind: "floor", suite: "stale", system: "hybrid", split: "test", group: "unmarked", metric: "accuracyAt1", min: 0 };
    expect(evaluate(report, unmarked).status).toBe("not_run"); // n = 0 gives a null, not a zero
    const emb: Check = { id: "e", kind: "floor", suite: "consolidate", variant: "embedding", pairs: "duplicates", metric: "recall", min: 0 };
    expect(evaluate(report, emb).status).toBe("not_run");
  });

  it("looks up privacy and consolidation numbers", () => {
    expect(lookup(report, { id: "a", kind: "floor", suite: "privacy", metric: "recall", min: 0 })).toBe(0.5);
    expect(lookup(report, { id: "b", kind: "floor", suite: "privacy", metric: "injectionRate", min: 0 })).toBe(1);
    expect(lookup(report, { id: "c", kind: "floor", suite: "privacy", metric: "noticeRate", min: 0 })).toBe(1);
    expect(lookup(report, { id: "d", kind: "floor", suite: "consolidate", variant: "lexical", pairs: "conflicts", metric: "recall", min: 0 })).toBe(1);
  });

  it("looks up documents numbers, and reports a split the run lacks as not run", () => {
    expect(lookup(report, { id: "f", kind: "floor", suite: "documents", metric: "factRetention", split: "test", min: 0 })).toBe(1);
    expect(lookup(report, { id: "g", kind: "floor", suite: "documents", metric: "docRecall5", min: 0 })).toBe(1);
    expect(lookup(report, { id: "h", kind: "floor", suite: "documents", metric: "topicFactRecall5", min: 0 })).toBe(0.5);
    expect(evaluate(report, { id: "i", kind: "floor", suite: "documents", metric: "factRetention", split: "dev", min: 0 }).status).toBe("not_run");
    expect(renderMarkdown(report)).toContain("## Suite 5: documents");
  });

  it("evaluateAll keeps the order of the file", () => {
    const t = parseThresholds({
      checks: [
        { id: "x", kind: "floor", suite: "privacy", metric: "recall", min: 0.9 },
        { id: "y", kind: "floor", suite: "privacy", metric: "precision", min: 0.9 },
      ],
    });
    expect(evaluateAll(report, t).map((o) => [o.id, o.status])).toEqual([["x", "fail"], ["y", "pass"]]);
  });
});

describe("targets and the exit code", () => {
  const floor: Check = { id: "f", kind: "floor", suite: "privacy", metric: "recall", min: 0.4 };
  const target: Check = { id: "t", kind: "target", suite: "privacy", metric: "recall", min: 0.9 };
  const rerank: Check = { id: "rr", kind: "target", suite: "retrieval", system: "hybrid+rerank", split: "test", metric: "recall5", min: 0.75 };

  it("labels floors PASS/FAIL and targets MET/MISSED, with the gap for a missed target", () => {
    expect(evaluate(report, floor)).toMatchObject({ label: "PASS", status: "pass" });
    expect(evaluate(report, { ...floor, min: 0.6 })).toMatchObject({ label: "FAIL", text: "f: 0.500 >= 0.6" });
    expect(evaluate(report, { ...target, min: 0.5 })).toMatchObject({ label: "MET" });
    expect(evaluate(report, target)).toMatchObject({ label: "MISSED", status: "fail", text: "t: 0.500 >= 0.9 (gap 0.400)" });
    const leak: Check = { id: "l", kind: "target", suite: "privacy", metric: "recall", max: 0.3 };
    expect(evaluate(report, leak).text).toBe("l: 0.500 <= 0.3 (gap 0.200)");
  });

  it("a target for a system that did not run is NOT RUN, never MET", () => {
    expect(evaluate(report, rerank)).toMatchObject({ label: "NOT RUN", status: "not_run", value: null });
  });

  it("reads a privacy category's recall, and a category with no cases is not run", () => {
    const cat: Check = { id: "c", kind: "target", suite: "privacy-category", category: "secret", min: 0.5 };
    expect(evaluate(report, cat)).toMatchObject({ label: "MET", value: 0.5 });
    expect(evaluate(report, { ...cat, category: "government_id" }).status).toBe("not_run");
  });

  it("exits 0 when every floor passes, whatever the targets do", () => {
    const outcomes = evaluateAll(report, parseThresholds({ checks: [floor, target, rerank] }));
    expect(outcomes.map((o) => o.label)).toEqual(["PASS", "MISSED", "NOT RUN"]);
    expect(exitCodeFor(outcomes)).toBe(0);
  });

  it("exits 1 when a floor fails or a floor did not run", () => {
    const failing = evaluateAll(report, parseThresholds({ checks: [{ ...floor, min: 0.9 }, target] }));
    expect(exitCodeFor(failing)).toBe(1);
    const notRun = evaluateAll(report, parseThresholds({ checks: [{ ...rerank, kind: "floor" }, target] }));
    expect(exitCodeFor(notRun)).toBe(1);
  });

  it("prints floors and targets separately with a tally", () => {
    const text = renderOutcomes(evaluateAll(report, parseThresholds({ checks: [floor, target, rerank] })));
    expect(text).toContain("Floors (a failure fails CI):\n\n- PASS f: 0.500 >= 0.4");
    expect(text).toContain("Targets (reported, never fail CI):\n\n- MISSED t: 0.500 >= 0.9 (gap 0.400)\n- NOT RUN rr:");
    expect(text).toContain("Floors: 1 passed, 0 failed, 0 not run. Targets: 0 met, 1 missed, 1 not run.");
    expect(text).not.toContain(String.fromCharCode(0x2014));
  });
});

describe("markdown report", () => {
  const md = renderMarkdown(report);

  it("shows the run details", () => {
    expect(md).toContain("Embedder: Xenova/bge-small-en-v1.5");
    expect(md).toContain("Commit: not a git checkout");
    expect(md).toContain("Clock: 2026-12-01T12:00:00.000Z");
    expect(md).toContain("30% dev, 70% test");
  });

  it("prints the measured numbers to three decimals and n/a for missing ones", () => {
    expect(md).toContain("| hybrid | 4 | 0.750 | 0.500 | 0.600 |");
    expect(md).toContain("| hybrid | unmarked | 0 | n/a | n/a | n/a |");
    expect(fmt(null)).toBe("n/a");
    expect(fmt(1 / 3)).toBe("0.333");
  });

  it("says plainly what is unavailable and that unmarked updates rely on ranking", () => {
    expect(md).toContain("hybrid+rerank: not available in Node (no local cross-encoder).");
    expect(md).toContain("| hybrid+rerank | n/a | n/a | n/a | n/a |");
    expect(md).toContain("relies on ranking alone");
    expect(md).toContain("embedding: the corpus was not embedded for this run.");
  });

  it("contains no em dash", () => {
    expect(md).not.toContain(String.fromCharCode(0x2014));
  });
});
