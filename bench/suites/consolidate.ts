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
}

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

export async function runConsolidate(snapshot: Snapshot, gold: ConsolidateGold, now: Date, embedder?: Embedder): Promise<ConsolidateResult> {
  const variants: ConsolidateVariant[] = [{ variant: "lexical", ...scoreConsolidation(await consolidate(snapshot, { now }), gold) }];
  variants.push(
    embedder
      ? { variant: "embedding", ...scoreConsolidation(await consolidate(snapshot, { now, embedder }), gold) }
      : { variant: "embedding", unavailable: "the corpus was not embedded for this run" },
  );
  return { goldDuplicates: gold.duplicates.length, goldConflicts: gold.conflicts.length, variants };
}
