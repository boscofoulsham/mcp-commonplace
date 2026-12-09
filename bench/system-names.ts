// The system names, kept apart from the systems themselves so that reading thresholds or a report
// does not load the retrieval engine.
export const SYSTEM_NAMES = ["v1", "bm25", "dense", "hybrid", "hybrid+rerank"] as const;
export type SystemName = (typeof SYSTEM_NAMES)[number];

/** Results kept per query: enough for nDCG@10. */
export const RESULT_DEPTH = 10;

export function parseSystemNames(csv: string): SystemName[] {
  const names = csv.split(",").map((s) => s.trim()).filter(Boolean);
  for (const n of names) {
    if (!(SYSTEM_NAMES as readonly string[]).includes(n)) {
      throw new Error(`unknown system "${n}"; choose from ${SYSTEM_NAMES.join(", ")}`);
    }
  }
  return names as SystemName[];
}
