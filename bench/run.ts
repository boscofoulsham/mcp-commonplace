// Runs the benchmark (DESIGN 7.5): `npm run bench` or
//   node bench/run.ts [--suite retrieval|stale|updates|privacy|consolidate|documents|all] [--split dev|test|all]
//                     [--systems v1,bm25,dense,hybrid,hybrid+rerank,v3-hybrid,...] [--json out] [--markdown out]
//                     [--thresholds file] [--no-embed]
// Prints the markdown report, writes bench/results/latest.json and latest.md, and exits 1 only when a
// floor in bench/thresholds.json fails or did not run. Targets are printed as MET, MISSED or NOT RUN and never fail it.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_CACHE_DIR } from "../src/store/index/local.ts";
import { LOCAL_RERANK_MODEL } from "../src/store/index/local-rerank.ts";
import { BENCH_NOW, BENCH_ROOT, embedCorpus, loadReranker, type Embedded } from "./env.ts";
import { currentCommit } from "./git.ts";
import { loadBench } from "./load.ts";
import { renderMarkdown, type BenchReport } from "./report.ts";
import type { Split } from "./split.ts";
import { buildCorpus } from "../src/core/retrieval/index.ts";
import type { RetrievalDeps } from "../src/core/types.ts";
import { benchDocuments } from "./documents.ts";
import { parseJsonl } from "./load.ts";
import { runConsolidate } from "./suites/consolidate.ts";
import { runDocuments } from "./suites/documents.ts";
import { runPrivacy } from "./suites/privacy.ts";
import { runRetrieval } from "./suites/retrieval.ts";
import { runStale } from "./suites/stale.ts";
import { createSystems, type SystemEnv } from "./systems.ts";
import { embeddingFor, parseSystemNames, SYSTEM_NAMES, usesReranker } from "./system-names.ts";
import { runUpdates } from "./suites/updates.ts";
import { evaluateAll, exitCodeFor, parseThresholds, renderOutcomes } from "./thresholds.ts";

const SUITES = ["retrieval", "stale", "updates", "privacy", "consolidate", "documents"] as const;
type Suite = (typeof SUITES)[number];

const USAGE = `usage: node bench/run.ts [--suite ${SUITES.join("|")}|all] [--split dev|test|all]
  [--systems ${SYSTEM_NAMES.join(",")}] [--json out] [--markdown out] [--thresholds file] [--no-embed]`;

const DocumentQuerySchema = z.union([
  z.strictObject({ id: z.string().min(1), query: z.string().min(1), document: z.string().regex(/^docs\/[a-z0-9-]+$/) }),
  z.strictObject({ id: z.string().min(1), query: z.string().min(1), fact_path: z.string().regex(/^[a-z0-9/-]+\.md$/) }),
]);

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
  const rankingSuites = suites.some((s) => s === "retrieval" || s === "stale");
  const wants = (text: "v2" | "v3"): boolean => rankingSuites && systemNames.some((n) => embeddingFor(n) === text);
  const wantsEmbedder = (wants("v2") || suites.includes("consolidate")) && !values["no-embed"];
  let embedded: Embedded | undefined;
  if (wantsEmbedder) {
    console.error(`embedding ${data.docs.length} lines (cache: ${join(DEFAULT_CACHE_DIR, "embeddings")}) ...`);
    embedded = await embedCorpus(data.docs, undefined, "v2");
    console.error(`embedded ${embedded.embedded} new, reused ${embedded.reused}`);
  }
  let embeddedV3: Embedded | undefined;
  // The documents suite measures what memory_search runs now, so it needs the v3 text.
  if ((wants("v3") || suites.includes("documents")) && !values["no-embed"]) {
    embeddedV3 = await embedCorpus(data.docs);
    console.error(`embedded ${embeddedV3.embedded} new, reused ${embeddedV3.reused} (v3 text)`);
  }
  const env: SystemEnv = { snapshot: data.snapshot, docs: data.docs, now: BENCH_NOW, ...(embedded ? { deps: embedded.deps } : {}), ...(embeddedV3 ? { depsV3: embeddedV3.deps } : {}) };
  if ((embedded || embeddedV3) && rankingSuites && systemNames.some(usesReranker)) {
    console.error(`loading the reranker ${LOCAL_RERANK_MODEL} (int8-quantised; Workers AI runs it unquantised) ...`);
    const loaded = await loadReranker();
    if ("reranker" in loaded) env.reranker = loaded.reranker;
    else {
      env.rerankerUnavailable = loaded.unavailable;
      console.error(loaded.unavailable);
    }
  }

  const systems = createSystems(env, systemNames);
  const report: BenchReport = {
    meta: {
      date: new Date().toISOString(),
      commit: currentCommit(),
      embedder: (embedded ?? embeddedV3)?.model ?? null,
      reranker: env.reranker ? `${LOCAL_RERANK_MODEL} (int8-quantised q8 weights; Workers AI runs the model unquantised)` : null,
      node: process.version,
      clock: BENCH_NOW.toISOString(),
      splits,
      corpus: { files: data.snapshot.files.length, docs: data.docs.length },
    },
  };
  if (suites.includes("retrieval")) report.retrieval = await runRetrieval(data.retrieval, systems, splits);
  if (suites.includes("stale")) report.stale = await runStale(data.stale, systems, splits);
  if (suites.includes("updates")) report.updates = await runUpdates(BENCH_ROOT, data, BENCH_NOW, splits);
  if (suites.includes("privacy")) {
    report.privacy = await runPrivacy(data.privacy, data.consolidate.injections, data.snapshot, data.retrieval.map((q) => q.query), BENCH_NOW);
  }
  if (suites.includes("consolidate")) {
    report.consolidate = await runConsolidate(data.snapshot, data.consolidate, BENCH_NOW, embedded?.deps.embedder);
  }
  if (suites.includes("documents")) {
    const file = join(BENCH_ROOT, "queries", "documents.jsonl");
    const queries = parseJsonl("documents.jsonl", await readFile(file, "utf8"), DocumentQuerySchema);
    const documentFiles = await benchDocuments(BENCH_NOW);
    // Hybrid needs the documents' passages embedded too; the fact lines come from the embedding cache.
    let hybrid: { alone: RetrievalDeps; withDocs: RetrievalDeps } | { unavailable: string } = {
      unavailable: "nothing was embedded in this run (--no-embed, or no suite needed the model)",
    };
    if (embeddedV3) {
      const all = buildCorpus({ head: "documents", files: [...data.snapshot.files, ...documentFiles] }, BENCH_NOW);
      hybrid = { alone: embeddedV3.deps, withDocs: (await embedCorpus(all)).deps };
    }
    report.documents = await runDocuments(data.snapshot, documentFiles, data.retrieval, queries, splits, BENCH_NOW, hybrid);
  }

  const markdown = renderMarkdown(report);
  await Promise.all([jsonOut, mdOut].map((f) => mkdir(dirname(f), { recursive: true })));
  await writeFile(jsonOut, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(mdOut, markdown);
  console.log(markdown);

  const outcomes = evaluateAll(report, parseThresholds(JSON.parse(await readFile(thresholdsFile, "utf8"))));
  console.log(renderOutcomes(outcomes));
  console.log(`\nWritten ${jsonOut} and ${mdOut}.`);
  return exitCodeFor(outcomes);
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(2);
  },
);
