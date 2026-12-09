// Suite 2: stale facts. For each query about a fact that was updated, does the system put the
// current line first (accuracy@1), keep it in the top 5, and keep every stale line out of the top 5
// (leak rate)?
//
// "marked" updates carry v2 metadata (until/superseded_by), so v2 search can drop the old line by
// date. "unmarked" updates are v1-style: the old line is still current as far as the metadata
// goes, and only ranking can put the new one first. The two groups are reported separately and
// must not be read as one number.
import type { StaleCase } from "../load.ts";
import type { Split } from "../split.ts";
import { ratio } from "../stats.ts";
import type { BenchSystem } from "../systems.ts";
import { RESULT_DEPTH, type SystemName } from "../system-names.ts";

export type StaleGroup = "marked" | "unmarked" | "all";

export interface StaleRow {
  n: number;
  /** Share of queries whose top result is the current line. */
  accuracyAt1: number | null;
  /** Share of queries with the current line in the top 5. */
  currentInTop5: number | null;
  /** Share of queries with at least one stale line in the top 5. */
  staleLeakRate: number | null;
}

export interface StaleSystemResult {
  system: SystemName;
  unavailable?: string;
  splits: Partial<Record<Split, Record<StaleGroup, StaleRow>>>;
}

export interface StaleResult {
  counts: Partial<Record<Split, Record<StaleGroup, number>>>;
  systems: StaleSystemResult[];
}

interface Outcome {
  c: StaleCase;
  top1: boolean;
  inTop5: boolean;
  leak: boolean;
}

function row(outcomes: Outcome[]): StaleRow {
  const n = outcomes.length;
  return {
    n,
    accuracyAt1: ratio(outcomes.filter((o) => o.top1).length, n),
    currentInTop5: ratio(outcomes.filter((o) => o.inTop5).length, n),
    staleLeakRate: ratio(outcomes.filter((o) => o.leak).length, n),
  };
}

function groups(outcomes: Outcome[]): Record<StaleGroup, StaleRow> {
  return {
    marked: row(outcomes.filter((o) => o.c.marked)),
    unmarked: row(outcomes.filter((o) => !o.c.marked)),
    all: row(outcomes),
  };
}

export async function runStale(cases: StaleCase[], systems: BenchSystem[], splits: Split[]): Promise<StaleResult> {
  const selected = cases.filter((c) => splits.includes(c.split));
  const counts: StaleResult["counts"] = {};
  for (const s of splits) {
    const inSplit = selected.filter((c) => c.split === s);
    counts[s] = { marked: inSplit.filter((c) => c.marked).length, unmarked: inSplit.filter((c) => !c.marked).length, all: inSplit.length };
  }

  const results: StaleSystemResult[] = [];
  for (const system of systems) {
    if (system.unavailable) {
      results.push({ system: system.name, unavailable: system.unavailable, splits: {} });
      continue;
    }
    const outcomes: Outcome[] = [];
    for (const c of selected) {
      const ranked = await system.search({ text: c.query, ...(c.asOf ? { asOf: c.asOf } : {}) }, RESULT_DEPTH);
      const top5 = ranked.slice(0, 5);
      outcomes.push({ c, top1: ranked[0] === c.current, inTop5: top5.includes(c.current), leak: top5.some((id) => c.stale.includes(id)) });
    }
    const bySplit: StaleSystemResult["splits"] = {};
    for (const s of splits) bySplit[s] = groups(outcomes.filter((o) => o.c.split === s));
    results.push({ system: system.name, splits: bySplit });
  }
  return { counts, systems: results };
}
