// The systems under test. Each maps a query to a ranked list of retrieval ids (`path#lineId`).
// v1 is the shipped token-overlap search; the others are the v2 pipeline in one mode each.
// A system that cannot run here says so in `unavailable`; it is reported as such, never faked.
import { searchSnapshot } from "../src/core/search.ts";
import { searchMemory } from "../src/core/retrieval/index.ts";
import type { SystemName } from "./system-names.ts";
import type { Reranker, RetrievalDeps, RetrievalDoc, Snapshot } from "../src/core/types.ts";

/** RRF constant used for the hybrid rows (DESIGN 7.4). */
export const RRF_K = 60;

export interface BenchQuery {
  text: string;
  /** YYYY-MM-DD. v1 has no temporal filter and ignores it. */
  asOf?: string;
}

export interface BenchSystem {
  name: SystemName;
  /** Why the system cannot run here, if it cannot. */
  unavailable?: string;
  /** Ranked ids, best first, at most `k`, no repeats. */
  search(query: BenchQuery, k: number): Promise<string[]>;
}

export interface SystemEnv {
  snapshot: Snapshot;
  docs: RetrievalDoc[];
  now: Date;
  /** Present when the corpus was embedded. Only its embedder and index are used; rerank comes from `reranker`. */
  deps?: RetrievalDeps;
  /** The cross-encoder for hybrid+rerank, present when it loaded. */
  reranker?: Reranker;
  /** Why the reranker did not load, when it was asked for and failed. */
  rerankerUnavailable?: string;
}

const NOT_AVAILABLE = (): Promise<string[]> => Promise.reject(new Error("system is not available"));

function unique(ids: string[]): string[] {
  return [...new Set(ids)];
}

/** Maps v1's `{path, line}` hits to retrieval ids: body lines by line number, line 1 (frontmatter) to the file doc. */
export function v1IdMapper(docs: RetrievalDoc[]): (path: string, line: number) => string {
  const byLine = new Map<string, string>();
  for (const d of docs) if (!d.fileLevel) byLine.set(`${d.path}:${d.line}`, d.id);
  return (path, line) => {
    const id = byLine.get(`${path}:${line}`);
    if (id) return id;
    if (line === 1) return `${path}#file`;
    throw new Error(`v1 returned ${path}:${line}, which is not a line of the corpus built by buildCorpus`);
  };
}

function v1System(env: SystemEnv): BenchSystem {
  const toId = v1IdMapper(env.docs);
  return {
    name: "v1",
    search: async (q, k) => unique(searchSnapshot(env.snapshot, q.text, { limit: k, now: env.now }).map((r) => toId(r.path, r.line))),
  };
}

type V2Name = "bm25" | "dense" | "hybrid" | "hybrid+rerank";

/** Why a v2 system cannot run in this environment, or undefined when it can. */
function v2Unavailable(env: SystemEnv, name: V2Name): string | undefined {
  if (name === "bm25") return undefined;
  if (!env.deps?.embedder || !env.deps.index) return "the corpus was not embedded for this run";
  if (name !== "hybrid+rerank" || env.reranker) return undefined;
  return env.rerankerUnavailable ?? "the reranker was not loaded for this run";
}

function v2System(env: SystemEnv, name: V2Name): BenchSystem {
  const unavailable = v2Unavailable(env, name);
  if (unavailable) return { name, unavailable, search: NOT_AVAILABLE };
  const mode = name === "bm25" ? "lexical" : name === "dense" ? "dense" : "hybrid";
  const reranks = name === "hybrid+rerank";
  // Only the embedder and index from env.deps, so a reranker there can never leak into the hybrid row.
  const { embedder, index } = env.deps ?? {};
  const deps: RetrievalDeps | undefined =
    mode === "lexical" || !embedder || !index ? undefined : { embedder, index, ...(reranks && env.reranker ? { reranker: env.reranker } : {}) };
  return {
    name,
    search: async (q, k) => {
      // rerankTopN is left at searchMemory's default, which is what the Worker runs with RERANK = "on".
      const out = await searchMemory(env.snapshot, { text: q.text, ...(q.asOf ? { asOf: q.asOf } : {}), limit: k, now: env.now }, deps, {
        mode,
        rrfK: RRF_K,
      });
      // A degraded run silently fell back to less (lexical, or fused order without rerank); reporting it
      // under this name would be a lie.
      if (out.degraded) throw new Error(`${name} degraded (${out.degraded}), so its numbers would be mislabelled`);
      if (reranks && out.results.length > 0 && !out.channels.includes("rerank")) throw new Error("hybrid+rerank ran without the reranker");
      return unique(out.results.map((r) => r.doc.id));
    },
  };
}

/**
 * Builds the requested systems. hybrid+rerank runs only with an embedded corpus and a loaded reranker (in the
 * benchmark, the int8-quantised local copy of the model Workers AI runs unquantised); otherwise it is reported as
 * unavailable with the reason.
 */
export function createSystems(env: SystemEnv, names: readonly SystemName[]): BenchSystem[] {
  return names.map((name) => (name === "v1" ? v1System(env) : v2System(env, name)));
}
