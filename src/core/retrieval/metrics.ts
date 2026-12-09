// Retrieval metrics for the benchmark (DESIGN 7.5), binary relevance. Pure functions over doc ids.
//
// Conventions shared by all three:
// - `retrieved` is the ranked list, best first; `relevant` is the gold set (order ignored).
// - A doc id repeated in `retrieved` counts once, at its first position; later copies are misses.
// - An empty gold set gives 0: there is nothing to find, so no credit is earned.
// - k must be a positive integer; anything else is a harness bug and throws.

function checkK(k: number): void {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`k must be a positive integer, got ${k}.`);
}

/** Flags per position of `retrieved`: true when the id is relevant and seen for the first time. */
function hits(retrieved: string[], relevant: string[]): boolean[] {
  const gold = new Set(relevant);
  const seen = new Set<string>();
  return retrieved.map((id) => {
    const hit = gold.has(id) && !seen.has(id);
    seen.add(id);
    return hit;
  });
}

/** Share of the relevant docs found in the top k: |top k and relevant| / |relevant|. */
export function recallAtK(retrieved: string[], relevant: string[], k: number): number {
  checkK(k);
  const gold = new Set(relevant);
  if (gold.size === 0) return 0;
  const found = hits(retrieved.slice(0, k), relevant).filter(Boolean).length;
  return found / gold.size;
}

/** Reciprocal rank of the first relevant doc (1-based), 0 when none is retrieved. Average over queries for MRR. */
export function mrr(retrieved: string[], relevant: string[]): number {
  if (relevant.length === 0) return 0;
  const i = hits(retrieved, relevant).indexOf(true);
  return i === -1 ? 0 : 1 / (i + 1);
}

/**
 * nDCG@k with binary gains: DCG = sum over the top k of rel_i / log2(i + 1) (i 1-based), divided by
 * the ideal DCG, which puts min(|relevant|, k) relevant docs in the first places.
 */
export function ndcgAtK(retrieved: string[], relevant: string[], k: number): number {
  checkK(k);
  const gold = new Set(relevant);
  if (gold.size === 0) return 0;
  let dcg = 0;
  hits(retrieved.slice(0, k), relevant).forEach((hit, i) => {
    if (hit) dcg += 1 / Math.log2(i + 2);
  });
  let ideal = 0;
  for (let i = 0; i < Math.min(gold.size, k); i++) ideal += 1 / Math.log2(i + 2);
  return dcg / ideal;
}
