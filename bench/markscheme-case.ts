// One markscheme v1 case = one threshold check. markscheme runs this command with the case input
// (a check id from bench/thresholds.json) on stdin and in MARKSCHEME_INPUT; it prints PASS or FAIL
// and exits 0 or 1. It reads the report that `npm run bench -- --split test` already wrote, so the
// model is not loaded once per case. A missing report or an unknown id exits 2 and is an error,
// never a pass.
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
  const id = await readInput();
  const thresholds = parseThresholds(JSON.parse(await readFile(join(BENCH_ROOT, "thresholds.json"), "utf8")));
  const check = thresholds.checks.find((c) => c.id === id);
  if (!check) {
    console.error(`ERROR no check called "${id}" in bench/thresholds.json`);
    return 2;
  }
  let report: BenchReport;
  try {
    report = JSON.parse(await readFile(join(BENCH_ROOT, "results", "latest.json"), "utf8")) as BenchReport;
  } catch {
    console.error("ERROR bench/results/latest.json is missing or unreadable: run `npm run bench -- --split test` first");
    return 2;
  }
  const outcome = evaluate(report, check);
  if (outcome.status === "not_run") {
    console.error(`ERROR ${outcome.text}`);
    return 2;
  }
  console.log(`${outcome.status === "pass" ? "PASS" : "FAIL"} ${outcome.text}`);
  return outcome.status === "pass" ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`ERROR ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  },
);
