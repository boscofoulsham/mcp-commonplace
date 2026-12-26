// Suite 1: retrieval quality. recall@5, MRR and nDCG@10 (binary gains) per system, overall and per
// query type, per split. Metric maths comes from src/core/retrieval/metrics.ts, shared with markscheme.
import { mrr, ndcgAtK, recallAtK } from "../../src/core/retrieval/metrics.ts";
import type { RetrievalCase } from "../load.ts";
import type { Split } from "../split.ts";
import { mean } from "../stats.ts";
import type { BenchSystem } from "../systems.ts";
import { RESULT_DEPTH, type SystemName } from "../system-names.ts";

export interface RetrievalRow {
  n: number;
  recall5: number | null;
  mrr: number | null;
  ndcg10: number | null;
}

export interface RetrievalSplitResult {
  overall: RetrievalRow;
  byType: Record<string, RetrievalRow>;
  /** Ids of queries with no gold line in the top 5, for debugging. */
  missed: string[];
  /**
   * Ids of queries where a gold line was folded under another line as "may be outdated", so it is not a result of its
   * own. The reader still sees it, but the check may have been wrong. Only for systems that fold.
   */
  goldFolded?: string[];
}

export interface RetrievalSystemResult {
  system: SystemName;
  unavailable?: string;
  splits: Partial<Record<Split, RetrievalSplitResult>>;
}

export interface RetrievalResult {
  /** Queries per split, as selected. */
  counts: Partial<Record<Split, number>>;
  systems: RetrievalSystemResult[];
}

interface Scored {
  c: RetrievalCase;
  recall5: number;
  mrr: number;
  ndcg10: number;
  goldFolded?: boolean;
}

function row(scored: Scored[]): RetrievalRow {
  return {
    n: scored.length,
    recall5: mean(scored.map((s) => s.recall5)),
    mrr: mean(scored.map((s) => s.mrr)),
    ndcg10: mean(scored.map((s) => s.ndcg10)),
  };
}

function summarise(scored: Scored[]): RetrievalSplitResult {
  const types = [...new Set(scored.map((s) => s.c.type))].sort();
  return {
    overall: row(scored),
    byType: Object.fromEntries(types.map((t) => [t, row(scored.filter((s) => s.c.type === t))])),
    missed: scored.filter((s) => s.recall5 === 0).map((s) => s.c.id),
    ...(scored.some((s) => s.goldFolded !== undefined) ? { goldFolded: scored.filter((s) => s.goldFolded).map((s) => s.c.id) } : {}),
  };
}

export async function runRetrieval(cases: RetrievalCase[], systems: BenchSystem[], splits: Split[]): Promise<RetrievalResult> {
  const selected = cases.filter((c) => splits.includes(c.split));
  const counts: Partial<Record<Split, number>> = {};
  for (const s of splits) counts[s] = selected.filter((c) => c.split === s).length;

  const results: RetrievalSystemResult[] = [];
  for (const system of systems) {
    if (system.unavailable) {
      results.push({ system: system.name, unavailable: system.unavailable, splits: {} });
      continue;
    }
    const scored: Scored[] = [];
    for (const c of selected) {
      const query = { text: c.query, ...(c.asOf ? { asOf: c.asOf } : {}), ...(c.also ? { also: c.also } : {}) };
      const ranked = await system.search(query, RESULT_DEPTH);
      const folded = await system.folded?.(query, RESULT_DEPTH);
      scored.push({
        c,
        recall5: recallAtK(ranked, c.gold, 5),
        mrr: mrr(ranked, c.gold),
        ndcg10: ndcgAtK(ranked, c.gold, 10),
        ...(folded ? { goldFolded: c.gold.some((g) => folded.has(g)) } : {}),
      });
    }
    const bySplit: Partial<Record<Split, RetrievalSplitResult>> = {};
    for (const s of splits) bySplit[s] = summarise(scored.filter((x) => x.c.split === s));
    results.push({ system: system.name, splits: bySplit });
  }
  return { counts, systems: results };
}
