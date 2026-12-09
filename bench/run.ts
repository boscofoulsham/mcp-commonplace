// Runs the benchmark (DESIGN 7.5): `npm run bench` or
//   node bench/run.ts [--suite retrieval|stale|privacy|consolidate|all] [--split dev|test|all]
//                     [--systems v1,bm25,dense,hybrid,hybrid+rerank] [--json out] [--markdown out]
//                     [--thresholds file] [--no-embed]
// Prints the markdown report, writes bench/results/latest.json and latest.md, and exits 1 when a
// threshold in bench/thresholds.json fails. Checks that did not run are listed and do not pass.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_CACHE_DIR } from "../src/store/index/local.ts";
import { BENCH_NOW, BENCH_ROOT, embedCorpus, type Embedded } from "./env.ts";
import { currentCommit } from "./git.ts";
import { loadBench } from "./load.ts";
import { renderMarkdown, type BenchReport } from "./report.ts";
import type { Split } from "./split.ts";
import { runConsolidate } from "./suites/consolidate.ts";
import { runPrivacy } from "./suites/privacy.ts";
import { runRetrieval } from "./suites/retrieval.ts";
import { runStale } from "./suites/stale.ts";
import { createSystems } from "./systems.ts";
import { parseSystemNames, SYSTEM_NAMES } from "./system-names.ts";
import { evaluateAll, parseThresholds } from "./thresholds.ts";

const SUITES = ["retrieval", "stale", "privacy", "consolidate"] as const;
type Suite = (typeof SUITES)[number];

const USAGE = `usage: node bench/run.ts [--suite ${SUITES.join("|")}|all] [--split dev|test|all]
  [--systems ${SYSTEM_NAMES.join(",")}] [--json out] [--markdown out] [--thresholds file] [--no-embed]`;

function pick<T extends string>(value: string | undefined, allowed: readonly T[], name: string, fallback: T | "all"): T[] {
  const v = value ?? fallback;
  if (v === "all") return [...allowed];
  if (!(allowed as readonly string[]).includes(v)) throw new Error(`--${name} must be ${allowed.join(", ")} or all, not "${v}"`);
  return [v as T];
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      suite: { type: "string" },
      split: { type: "string" },
      systems: { type: "string" },
      json: { type: "string" },
      markdown: { type: "string" },
      thresholds: { type: "string" },
      "no-embed": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const suites = pick<Suite>(values.suite, SUITES, "suite", "all");
  const splits = pick<Split>(values.split, ["dev", "test"], "split", "all");
  const systemNames = values.systems ? parseSystemNames(values.systems) : [...SYSTEM_NAMES];
  const jsonOut = resolve(values.json ?? join(BENCH_ROOT, "results", "latest.json"));
  const mdOut = resolve(values.markdown ?? join(BENCH_ROOT, "results", "latest.md"));
  const thresholdsFile = resolve(values.thresholds ?? join(BENCH_ROOT, "thresholds.json"));

  const data = await loadBench(BENCH_ROOT, BENCH_NOW);
  const wantsDense = suites.some((s) => s === "retrieval" || s === "stale") && systemNames.some((n) => n === "dense" || n === "hybrid");
  const wantsEmbedder = (wantsDense || suites.includes("consolidate")) && !values["no-embed"];
  let embedded: Embedded | undefined;
  if (wantsEmbedder) {
    console.error(`embedding ${data.docs.length} lines (cache: ${join(DEFAULT_CACHE_DIR, "embeddings")}) ...`);
    embedded = await embedCorpus(data.docs);
    console.error(`embedded ${embedded.embedded} new, reused ${embedded.reused}`);
  }

  const systems = createSystems({ snapshot: data.snapshot, docs: data.docs, now: BENCH_NOW, ...(embedded ? { deps: embedded.deps } : {}) }, systemNames);
  const report: BenchReport = {
    meta: {
      date: new Date().toISOString(),
      commit: currentCommit(),
      embedder: embedded?.model ?? null,
      node: process.version,
      clock: BENCH_NOW.toISOString(),
      splits,
      corpus: { files: data.snapshot.files.length, docs: data.docs.length },
    },
  };
  if (suites.includes("retrieval")) report.retrieval = await runRetrieval(data.retrieval, systems, splits);
  if (suites.includes("stale")) report.stale = await runStale(data.stale, systems, splits);
  if (suites.includes("privacy")) {
    report.privacy = await runPrivacy(data.privacy, data.consolidate.injections, data.snapshot, data.retrieval.map((q) => q.query), BENCH_NOW);
  }
  if (suites.includes("consolidate")) {
    report.consolidate = await runConsolidate(data.snapshot, data.consolidate, BENCH_NOW, embedded?.deps.embedder);
  }

  const markdown = renderMarkdown(report);
  await Promise.all([jsonOut, mdOut].map((f) => mkdir(dirname(f), { recursive: true })));
  await writeFile(jsonOut, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(mdOut, markdown);
  console.log(markdown);

  const outcomes = evaluateAll(report, parseThresholds(JSON.parse(await readFile(thresholdsFile, "utf8"))));
  console.log("## Thresholds\n");
  for (const o of outcomes) console.log(`- ${o.status === "pass" ? "PASS" : o.status === "fail" ? "FAIL" : "SKIPPED"} ${o.text}`);
  const failed = outcomes.filter((o) => o.status === "fail").length;
  const skipped = outcomes.filter((o) => o.status === "not_run").length;
  console.log(`\n${failed} failed, ${skipped} not run, ${outcomes.length - failed - skipped} passed. Written ${jsonOut} and ${mdOut}.`);
  return failed > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(2);
  },
);
