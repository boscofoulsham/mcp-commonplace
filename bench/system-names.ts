// The system names, kept apart from the systems themselves so that reading thresholds or a report
// does not load the retrieval engine.
// The first five are the v2 systems, kept exactly as they were so results stay comparable over time. The v3 ones run
// the current pipeline; "+also" adds the other phrasings in queries/also.jsonl, as a calling agent would.
export const V3_SYSTEM_NAMES = ["v3-lexical", "v3-lexical+also", "v3-hybrid", "v3-hybrid+also", "v3-hybrid+rerank"] as const;
export const SYSTEM_NAMES = ["v1", "bm25", "dense", "hybrid", "hybrid+rerank", ...V3_SYSTEM_NAMES] as const;
export type SystemName = (typeof SYSTEM_NAMES)[number];

/** Which embedded corpus a system reads: v2 embedded the line with its file name and heading, v3 adds the description. */
export function embeddingFor(name: SystemName): "v2" | "v3" | undefined {
  if (name === "v1" || name === "bm25" || name.startsWith("v3-lexical")) return undefined;
  return name.startsWith("v3-") ? "v3" : "v2";
}

export const usesReranker = (name: SystemName): boolean => name.endsWith("+rerank");
export const usesAlso = (name: SystemName): boolean => name.endsWith("+also");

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
