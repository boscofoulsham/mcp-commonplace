// One markscheme v1 case = one check from bench/thresholds.json. markscheme runs this command with
// the case input (a check id) on stdin and in MARKSCHEME_INPUT. It reads the report that
// `npm run bench -- --split test` already wrote, so the model is not loaded once per case.
//
// Output and exit code:
//   floor:  PASS (exit 0) or FAIL (exit 1)
//   target: MET (exit 0), MISSED (exit 1) or NOT RUN (exit 1); a target is never a pass unless met
// A missing report, an unknown id, or a floor with no measured value exits 2: that is a broken
// setup, an error in markscheme's scoring, never a pass.
// MARKSCHEME_BENCH_DIR points at another bench directory (the tests use it); the default is this one.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { BENCH_ROOT } from "./env.ts";
import type { BenchReport } from "./report.ts";
import { evaluate, parseThresholds } from "./thresholds.ts";

async function readInput(): Promise<string> {
  const fromEnv = process.env.MARKSCHEME_INPUT?.trim();
  if (fromEnv) return fromEnv;
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main(): Promise<number> {
  const dir = process.env.MARKSCHEME_BENCH_DIR ?? BENCH_ROOT;
  const id = await readInput();
  const thresholds = parseThresholds(JSON.parse(await readFile(join(dir, "thresholds.json"), "utf8")));
  const check = thresholds.checks.find((c) => c.id === id);
  if (!check) {
    console.error(`ERROR no check called "${id}" in bench/thresholds.json`);
    return 2;
  }
  let report: BenchReport;
  try {
    report = JSON.parse(await readFile(join(dir, "results", "latest.json"), "utf8")) as BenchReport;
  } catch {
    console.error("ERROR bench/results/latest.json is missing or unreadable: run `npm run bench -- --split test` first");
    return 2;
  }
  const outcome = evaluate(report, check);
  if (outcome.status === "not_run" && check.kind === "floor") {
    console.error(`ERROR ${outcome.text}`);
    return 2;
  }
  console.log(`${outcome.label} ${outcome.text}`);
  return outcome.status === "pass" ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`ERROR ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  },
);
