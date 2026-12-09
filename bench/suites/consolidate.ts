// Suite 4: consolidation. Precision and recall of near-duplicate pairs (order-insensitive) and of
// same-key conflicts against the gold files. A conflict counts only when both its key and its exact
// set of lines match, so a half-right conflict is one miss and one false alarm, not a hit.
import { consolidate } from "../../src/core/consolidate/index.ts";
import type { Embedder, Snapshot } from "../../src/core/types.ts";
import type { ConsolidateGold } from "../load.ts";
import { pairKey, setPrecisionRecall, type PrecisionRecall } from "../stats.ts";

export interface ConsolidateVariant {
  /** "lexical" runs without an embedder; "embedding" adds embedding similarity. */
  variant: "lexical" | "embedding";
  unavailable?: string;
  duplicates?: PrecisionRecall;
  conflicts?: PrecisionRecall;
  /** Duplicates scored on areas/ and projects/ only: the held-out half (thresholds were tuned on the other half). */
  heldOutDuplicates?: PrecisionRecall;
}

/**
 * The corpus was written in two slices by two writers. Consolidation thresholds were tuned on slice A
 * (profile, preferences, people/, topics/); slice B (areas/, projects/) is held out.
 */
export const isHeldOut = (path: string): boolean => path.startsWith("areas/") || path.startsWith("projects/");

export interface ConsolidateResult {
  goldDuplicates: number;
  goldConflicts: number;
  variants: ConsolidateVariant[];
}

interface Located {
  path: string;
  lineId: string;
}

const idOf = (l: Located): string => `${l.path}#${l.lineId}`;
const conflictKey = (key: string, ids: string[]): string => `${key}::${[...ids].sort().join(",")}`;

export interface ConsolidationLike {
  duplicates: { a: Located; b: Located }[];
  conflicts: { key: string; lines: Located[] }[];
}

/** Scores one consolidation report against the gold labels. */
export function scoreConsolidation(report: ConsolidationLike, gold: ConsolidateGold): Pick<ConsolidateVariant, "duplicates" | "conflicts"> {
  return {
    duplicates: setPrecisionRecall(
      report.duplicates.map((d) => pairKey(idOf(d.a), idOf(d.b))),
      gold.duplicates.map(([a, b]) => pairKey(a, b)),
    ),
    conflicts: setPrecisionRecall(
      report.conflicts.map((c) => conflictKey(c.key, c.lines.map(idOf))),
      gold.conflicts.map((c) => conflictKey(c.key, c.ids)),
    ),
  };
}

/** Duplicate precision and recall over pairs whose two lines are both in the held-out slice. */
export function scoreHeldOutDuplicates(report: ConsolidationLike, gold: ConsolidateGold): PrecisionRecall {
  const inSlice = (a: string, b: string): boolean => isHeldOut(a) && isHeldOut(b);
  return setPrecisionRecall(
    report.duplicates.filter((d) => inSlice(d.a.path, d.b.path)).map((d) => pairKey(idOf(d.a), idOf(d.b))),
    gold.duplicates.filter(([a, b]) => inSlice(a, b)).map(([a, b]) => pairKey(a, b)),
  );
}

function score(report: ConsolidationLike, gold: ConsolidateGold): Pick<ConsolidateVariant, "duplicates" | "conflicts" | "heldOutDuplicates"> {
  return { ...scoreConsolidation(report, gold), heldOutDuplicates: scoreHeldOutDuplicates(report, gold) };
}

export async function runConsolidate(snapshot: Snapshot, gold: ConsolidateGold, now: Date, embedder?: Embedder): Promise<ConsolidateResult> {
  const variants: ConsolidateVariant[] = [{ variant: "lexical", ...score(await consolidate(snapshot, { now }), gold) }];
  variants.push(
    embedder
      ? { variant: "embedding", ...score(await consolidate(snapshot, { now, embedder }), gold) }
      : { variant: "embedding", unavailable: "the corpus was not embedded for this run" },
  );
  return { goldDuplicates: gold.duplicates.length, goldConflicts: gold.conflicts.length, variants };
}
