// The systems under test. Each maps a query to a ranked list of retrieval ids (`path#lineId`).
// v1 is the shipped token-overlap search; the others are the v2 pipeline in one mode each.
// A system that cannot run here says so in `unavailable`; it is reported as such, never faked.
import { searchSnapshot } from "../src/core/search.ts";
import { searchMemory, V2_PIPELINE } from "../src/core/retrieval/index.ts";
import { embeddingFor, usesAlso, usesReranker, type SystemName } from "./system-names.ts";
import type { Reranker, RetrievalDeps, RetrievalDoc, Snapshot } from "../src/core/types.ts";

/** RRF constant used for the hybrid rows (DESIGN 7.4). */
export const RRF_K = 60;

export interface BenchQuery {
  text: string;
  /** YYYY-MM-DD. v1 has no temporal filter and ignores it. */
  asOf?: string;
  /** Other phrasings; only the "+also" systems read them. */
  also?: string[];
}

export interface BenchSystem {
  name: SystemName;
  /** Why the system cannot run here, if it cannot. */
  unavailable?: string;
  /** Ranked ids, best first, at most `k`, no repeats. */
  search(query: BenchQuery, k: number): Promise<string[]>;
  /** For systems that fold older lines with the same key in the same file: older id to the id it is shown under, within the top k results. */
  folded?(query: BenchQuery, k: number): Promise<Map<string, string>>;
  /** For the same systems: a result's id to the newer line it names to compare with. */
  compared?(query: BenchQuery, k: number): Promise<Map<string, string>>;
}

export interface SystemEnv {
  snapshot: Snapshot;
  docs: RetrievalDoc[];
  now: Date;
  /** Present when the corpus was embedded as v2 did. Only its embedder and index are used; rerank comes from `reranker`. */
  deps?: RetrievalDeps;
  /** The same with the text v3 embeds. */
  depsV3?: RetrievalDeps;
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

type PipelineName = Exclude<SystemName, "v1">;

/** Why a system cannot run in this environment, or undefined when it can. */
function whyUnavailable(env: SystemEnv, name: PipelineName): string | undefined {
  if (!embeddingFor(name)) return undefined;
  const deps = depsFor(env, name);
  if (!deps?.embedder || !deps.index) return "the corpus was not embedded for this run";
  if (!usesReranker(name) || env.reranker) return undefined;
  return env.rerankerUnavailable ?? "the reranker was not loaded for this run";
}

function depsFor(env: SystemEnv, name: PipelineName): RetrievalDeps | undefined {
  const which = embeddingFor(name);
  return which === "v3" ? env.depsV3 : which === "v2" ? env.deps : undefined;
}

function pipelineSystem(env: SystemEnv, name: PipelineName): BenchSystem {
  const unavailable = whyUnavailable(env, name);
  if (unavailable) return { name, unavailable, search: NOT_AVAILABLE };
  const v3 = name.startsWith("v3-");
  const mode = !embeddingFor(name) ? "lexical" : name === "dense" ? "dense" : "hybrid";
  const reranks = usesReranker(name);
  // Only the embedder and index from env.deps, so a reranker there can never leak into the hybrid row.
  const { embedder, index } = depsFor(env, name) ?? {};
  const deps: RetrievalDeps | undefined =
    mode === "lexical" || !embedder || !index ? undefined : { embedder, index, timeoutMs: 0, ...(reranks && env.reranker ? { reranker: env.reranker } : {}) };
  // search and folded are asked about the same query in turn; keep the last answer so reranking runs once.
  let last: { key: string; hits: ReturnType<typeof compute> } | undefined;
  const run = (q: BenchQuery, k: number): ReturnType<typeof compute> => {
    const key = JSON.stringify([q, k]);
    if (last?.key !== key) last = { key, hits: compute(q, k) };
    return last.hits;
  };
  const compute = async (q: BenchQuery, k: number) => {
      // Everything else is left at searchMemory's defaults, which is what the Worker runs (with RERANK = "on" for rerank).
      const out = await searchMemory(env.snapshot, { text: q.text, ...(q.asOf ? { asOf: q.asOf } : {}), limit: k, now: env.now }, deps, {
        mode,
        ...(v3 ? {} : { ...V2_PIPELINE, rrfK: RRF_K }),
        ...(usesAlso(name) && q.also ? { also: q.also } : {}),
      });
      // A degraded run silently fell back to less (lexical, or fused order without rerank); reporting it
      // under this name would be a lie.
      if (out.degraded) throw new Error(`${name} degraded (${out.degraded}), so its numbers would be mislabelled`);
      if (reranks && out.results.length > 0 && !out.channels.includes("rerank")) throw new Error(`${name} ran without the reranker`);
      return out.results;
  };
  return {
    name,
    search: async (q, k) => unique((await run(q, k)).map((r) => r.doc.id)),
    ...(v3
      ? {
          folded: async (q, k) => new Map((await run(q, k)).flatMap((r) => (r.olderSameKey ?? []).map((o) => [o.doc.id, r.doc.id] as const))),
          compared: async (q, k) => new Map((await run(q, k)).flatMap((r) => (r.compareWith ?? []).flatMap((c) => (c.age === "newer" ? [[r.doc.id, c.doc.id] as const] : [])))),
        }
      : {}),
  };
}

/**
 * Builds the requested systems. hybrid+rerank runs only with an embedded corpus and a loaded reranker (in the
 * benchmark, the int8-quantised local copy of the model Workers AI runs unquantised); otherwise it is reported as
 * unavailable with the reason.
 */
export function createSystems(env: SystemEnv, names: readonly SystemName[]): BenchSystem[] {
  return names.map((name) => (name === "v1" ? v1System(env) : pipelineSystem(env, name)));
}
