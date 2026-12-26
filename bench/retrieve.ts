// The retrieval contract for markscheme v2's `type: retrieval` assertion:
//   node bench/retrieve.ts --system hybrid --query "..." [--as-of YYYY-MM-DD] [--k 10]
// prints exactly one line on stdout, {"results":[{"id":"<path#lineId>"},...]}. Progress goes to stderr.
import { parseArgs } from "node:util";
import { isIsoDate } from "../src/core/temporal.ts";
import { BENCH_NOW, BENCH_ROOT, embedCorpus, loadReranker } from "./env.ts";
import { loadCorpus } from "./load.ts";
import { embeddingFor, parseSystemNames, usesReranker, type SystemName } from "./system-names.ts";
import { createSystems, type BenchSystem } from "./systems.ts";

/** Parses and validates the command line. Throws a plain Error naming the bad option. */
export function parseRetrieveArgs(argv: string[]): { system: SystemName; query: string; asOf?: string; k: number; root: string } {
  const { values } = parseArgs({
    args: argv,
    options: {
      system: { type: "string" },
      query: { type: "string" },
      "as-of": { type: "string" },
      k: { type: "string" },
      // The bench directory; only the tests use it, to point at a small fixture corpus.
      root: { type: "string" },
    },
    strict: true,
  });
  if (!values.query) throw new Error("--query is required");
  const [system] = parseSystemNames(values.system ?? "hybrid");
  if (!system) throw new Error("--system is required");
  const asOf = values["as-of"];
  if (asOf !== undefined && !isIsoDate(asOf)) throw new Error(`--as-of must be a date like 2026-12-01, not "${asOf}"`);
  const k = values.k === undefined ? 10 : Number(values.k);
  if (!Number.isInteger(k) || k < 1 || k > 100) throw new Error(`--k must be a whole number from 1 to 100, not "${values.k}"`);
  return { system, query: values.query, ...(asOf ? { asOf } : {}), k, root: values.root ?? BENCH_ROOT };
}

/** The contract's output line for a ranked list of ids. */
export function formatResults(ids: string[]): string {
  return JSON.stringify({ results: ids.map((id) => ({ id })) });
}

export async function retrieve(system: BenchSystem, query: string, asOf: string | undefined, k: number): Promise<string> {
  return formatResults(await system.search({ text: query, ...(asOf ? { asOf } : {}) }, k));
}

async function main(): Promise<void> {
  const args = parseRetrieveArgs(process.argv.slice(2));
  const data = await loadCorpus(args.root, BENCH_NOW);
  const text = embeddingFor(args.system);
  const embedded = text ? await embedCorpus(data.docs, undefined, text) : undefined;
  const loaded = usesReranker(args.system) ? await loadReranker() : undefined;
  const [system] = createSystems(
    {
      snapshot: data.snapshot,
      docs: data.docs,
      now: BENCH_NOW,
      ...(embedded ? (text === "v3" ? { depsV3: embedded.deps } : { deps: embedded.deps }) : {}),
      ...(loaded && "reranker" in loaded ? { reranker: loaded.reranker } : {}),
      ...(loaded && "unavailable" in loaded ? { rerankerUnavailable: loaded.unavailable } : {}),
    },
    [args.system],
  );
  if (!system) throw new Error("no system");
  if (system.unavailable) throw new Error(`${system.name} is unavailable: ${system.unavailable}`);
  console.log(await retrieve(system, args.query, args.asOf, args.k));
}

// Only run when executed directly, so tests can import the helpers.
if (process.argv[1] === import.meta.filename) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(2);
  });
}
