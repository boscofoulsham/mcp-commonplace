// Reciprocal Rank Fusion (DESIGN 7.4): channels with incomparable scores (BM25, cosine) are merged
// by rank alone, score = sum over channels of 1 / (k + rank).
import type { ChannelName, RetrievalDoc, ScoredDoc } from "../types.ts";
import { compareDocs } from "./corpus.ts";

export const RRF_K = 60;

export interface ChannelList {
  name: ChannelName;
  /** Best first. */
  items: { doc: RetrievalDoc; score: number }[];
}

/**
 * Fuses ranked lists. Ranks are 1-based; a doc repeated within one list counts once, at its best
 * rank. Each result records its rank and channel-local score per channel, and `score` and `fused`
 * both hold the fused value. Order: higher fused score, then path, then line, then id, so equal
 * inputs always give the same order.
 */
export function rrf(lists: ChannelList[], k: number = RRF_K): ScoredDoc[] {
  if (!Number.isFinite(k) || k < 0) throw new RangeError(`rrf: k must be a number of 0 or more, got ${k}.`);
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
      entry.score += 1 / (k + rank);
      entry.fused = entry.score;
      entry.channels[list.name] = { rank, score: item.score };
    }
  }
  return [...byId.values()].sort((a, b) => b.score - a.score || compareDocs(a.doc, b.doc));
}
