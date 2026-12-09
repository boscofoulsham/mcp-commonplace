// The systems under test. Each maps a query to a ranked list of retrieval ids (`path#lineId`).
// v1 is the shipped token-overlap search; the others are the v2 pipeline in one mode each.
// A system that cannot run here says so in `unavailable`; it is reported as such, never faked.
import { searchSnapshot } from "../src/core/search.ts";
import { searchMemory } from "../src/core/retrieval/index.ts";
import type { SystemName } from "./system-names.ts";
import type { RetrievalDeps, RetrievalDoc, Snapshot } from "../src/core/types.ts";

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
  /** Present when the corpus was embedded. */
  deps?: RetrievalDeps;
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

function v2System(env: SystemEnv, name: "bm25" | "dense" | "hybrid"): BenchSystem {
  const mode = name === "bm25" ? "lexical" : name;
  const needsEmbedder = mode !== "lexical";
  if (needsEmbedder && !env.deps?.embedder) {
    return { name, unavailable: "the corpus was not embedded for this run", search: NOT_AVAILABLE };
  }
  return {
    name,
    search: async (q, k) => {
      const out = await searchMemory(
        env.snapshot,
        { text: q.text, ...(q.asOf ? { asOf: q.asOf } : {}), limit: k, now: env.now },
        needsEmbedder ? env.deps : undefined,
        { mode, rrfK: RRF_K },
      );
      // A degraded run silently fell back to another mode; reporting it under this name would be a lie.
      if (needsEmbedder && out.degraded) throw new Error(`${name} degraded to another mode, so its numbers would be mislabelled`);
      return unique(out.results.map((r) => r.doc.id));
    },
  };
}

/** Builds the requested systems. hybrid+rerank is always unavailable in Node: there is no local cross-encoder. */
export function createSystems(env: SystemEnv, names: readonly SystemName[]): BenchSystem[] {
  return names.map((name) => {
    if (name === "v1") return v1System(env);
    if (name === "hybrid+rerank") {
      return { name, unavailable: "not available in Node (no local cross-encoder; the reranker runs only on Workers AI)", search: NOT_AVAILABLE };
    }
    return v2System(env, name);
  });
}
