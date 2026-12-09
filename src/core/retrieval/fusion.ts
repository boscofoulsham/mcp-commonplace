// Reciprocal Rank Fusion (DESIGN 7.4): channels with incomparable scores (BM25, cosine) are merged
// by rank alone, score = sum over channels of 1 / (k + rank).
import type { ChannelName, RetrievalDoc, ScoredDoc } from "../types.ts";
import { compareDocs } from "./corpus.ts";

export const RRF_K = 60;

/**
 * Default hybrid weights: equal. A grid search on the benchmark's dev split (k 10 to 60, dense weight
 * 1 to 3, 20 or 50 candidates per channel) found no setting better than plain RRF by more than two of
 * 36 queries, which is within noise, so the standard method stays and the option exists for tuning.
 */
export const HYBRID_WEIGHTS: ChannelWeights = {};

/** Per-channel multipliers for weighted RRF; a missing channel weighs 1. */
export type ChannelWeights = Partial<Record<ChannelName, number>>;

export interface ChannelList {
  name: ChannelName;
  /** Best first. */
  items: { doc: RetrievalDoc; score: number }[];
}

/**
 * Fuses ranked lists (weighted RRF: each channel's 1 / (k + rank) is multiplied by its weight, 1 by
 * default). Ranks are 1-based; a doc repeated within one list counts once, at its best
 * rank. Each result records its rank and channel-local score per channel, and `score` and `fused`
 * both hold the fused value. Order: higher fused score, then path, then line, then id, so equal
 * inputs always give the same order.
 */
export function rrf(lists: ChannelList[], k: number = RRF_K, weights: ChannelWeights = {}): ScoredDoc[] {
  if (!Number.isFinite(k) || k < 0) throw new RangeError(`rrf: k must be a number of 0 or more, got ${k}.`);
  for (const [name, w] of Object.entries(weights)) {
    if (!Number.isFinite(w) || w < 0) throw new RangeError(`rrf: the weight for ${name} must be a number of 0 or more, got ${w}.`);
  }
  const byId = new Map<string, ScoredDoc>();
  for (const list of lists) {
    const seen = new Set<string>();
    let rank = 0;
    for (const item of list.items) {
      if (seen.has(item.doc.id)) continue;
      seen.add(item.doc.id);
      rank++;
      let entry = byId.get(item.doc.id);
      if (!entry) {
        entry = { doc: item.doc, score: 0, fused: 0, channels: {} };
        byId.set(item.doc.id, entry);
      }
      entry.score += (weights[list.name] ?? 1) / (k + rank);
      entry.fused = entry.score;
      entry.channels[list.name] = { rank, score: item.score };
    }
  }
  return [...byId.values()].sort((a, b) => b.score - a.score || compareDocs(a.doc, b.doc));
}
