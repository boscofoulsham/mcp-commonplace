// Runs the real bench/markscheme-case.ts as markscheme would (a child process, the check id in
// MARKSCHEME_INPUT), against a temporary bench directory so no real results are needed.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "bench", "markscheme-case.ts");

const thresholds = {
  checks: [
    { id: "floor-ok", kind: "floor", suite: "privacy", metric: "recall", min: 0.5 },
    { id: "floor-bad", kind: "floor", suite: "privacy", metric: "recall", min: 0.9 },
    { id: "floor-none", kind: "floor", suite: "retrieval", system: "hybrid+rerank", split: "test", metric: "recall5", min: 0.5 },
    { id: "target-met", kind: "target", suite: "privacy", metric: "recall", min: 0.5 },
    { id: "target-missed", kind: "target", suite: "privacy", metric: "recall", min: 0.9 },
    { id: "target-none", kind: "target", suite: "retrieval", system: "hybrid+rerank", split: "test", metric: "recall5", min: 0.75 },
  ],
};
const report = {
  meta: { date: "d", commit: null, embedder: null, node: "v22", clock: "c", splits: ["test"], corpus: { files: 1, docs: 1 } },
  privacy: {
    n: 2, tp: 1, fp: 0, fn: 1, tn: 0, precision: 1, recall: 0.6, byCategory: {}, missed: [], falsePositives: [],
    injection: { n: 1, refused: 1, rate: 1, missed: [] }, notice: { checked: 1, withNotice: 1, rate: 1, missing: [] },
  },
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "markscheme-case-"));
  writeFileSync(join(dir, "thresholds.json"), JSON.stringify(thresholds));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeReport(): void {
  mkdirSync(join(dir, "results"));
  writeFileSync(join(dir, "results", "latest.json"), JSON.stringify(report));
}

function run(id: string): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [SCRIPT], {
    env: { ...process.env, MARKSCHEME_BENCH_DIR: dir, MARKSCHEME_INPUT: id },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

describe("bench/markscheme-case.ts", () => {
  it("exits 2 with a hint when the report is missing", () => {
    const r = run("floor-ok");
    expect(r.code).toBe(2);
    expect(r.err).toContain("run `npm run bench -- --split test` first");
    expect(r.out).toBe("");
  });

  it("exits 2 for an unknown check id", () => {
    writeReport();
    const r = run("nope");
    expect(r.code).toBe(2);
    expect(r.err).toContain('no check called "nope"');
  });

  it("a floor prints PASS and exits 0, or FAIL and exits 1", () => {
    writeReport();
    expect(run("floor-ok")).toMatchObject({ code: 0, out: "PASS floor-ok: 0.600 >= 0.5" });
    expect(run("floor-bad")).toMatchObject({ code: 1, out: "FAIL floor-bad: 0.600 >= 0.9" });
  });

  it("a floor with no measured value is an error (exit 2), never a pass", () => {
    writeReport();
    const r = run("floor-none");
    expect(r.code).toBe(2);
    expect(r.err).toContain("not run");
    expect(r.out).toBe("");
  });

  it("a target prints MET and exits 0, or MISSED with the gap and exits 1", () => {
    writeReport();
    expect(run("target-met")).toMatchObject({ code: 0, out: "MET target-met: 0.600 >= 0.5" });
    expect(run("target-missed")).toMatchObject({ code: 1, out: "MISSED target-missed: 0.600 >= 0.9 (gap 0.300)" });
  });

  it("a target that did not run prints NOT RUN and exits 1, so it can never score as met", () => {
    writeReport();
    const r = run("target-none");
    expect(r.code).toBe(1);
    expect(r.out).toBe("NOT RUN target-none: not run (no measured value in this report)");
  });
});
