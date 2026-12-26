// Two ways to merge the channels. scoreFusion is the default since v3; rrf is what v2 used, and still how a single
// lexical list is scored.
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

/**
 * Share of the fused score that comes from the dense channel. Chosen on the benchmark's dev split, where 0.7 to 0.9
 * gave the same results within two queries of 36 (docs/retrieval-v3.md).
 */
export const DENSE_SHARE = 0.8;

/** Weight of each extra phrasing beside the user's own words, which count 1. */
export const ALSO_WEIGHT = 0.5;

/** One phrasing's channel lists, best first. A missing channel did not run. */
export interface PhrasingLists {
  lexical?: { items: { doc: RetrievalDoc; score: number }[]; maxScore: number };
  dense?: { doc: RetrievalDoc; score: number }[];
}

/**
 * Score fusion: for each phrasing, share * cosine + (1 - share) * (BM25 score / the best score the query could get),
 * then the weighted mean over phrasings (the first counts 1, the others ALSO_WEIGHT).
 *
 * Why not ranks: a paraphrased question shares a word or two with many lines. RRF gives the first of those weak
 * matches as much as the first dense hit, so a line middling in both lists beats the line dense ranks first. Here a
 * weak match keeps a weak score. A line a dense list left out scores as its last entry did, which is the most it can
 * have been worth.
 */
export function scoreFusion(phrasings: PhrasingLists[], share: number = DENSE_SHARE): ScoredDoc[] {
  if (!Number.isFinite(share) || share < 0 || share > 1) throw new RangeError(`scoreFusion: share must be from 0 to 1, got ${share}.`);
  const byId = new Map<string, ScoredDoc>();
  const totals = phrasings.map(({ lexical, dense }) => {
    const wDense = dense ? (lexical ? share : 1) : 0;
    const floor = wDense * (dense?.at(-1)?.score ?? 0);
    const own = new Map<string, number>();
    const note = (name: ChannelName, item: { doc: RetrievalDoc; score: number }, rank: number): void => {
      let entry = byId.get(item.doc.id);
      if (!entry) {
        entry = { doc: item.doc, score: 0, fused: 0, channels: {} };
        byId.set(item.doc.id, entry);
      }
      // Report the phrasing that ranked the line best in this channel; the earlier phrasing wins a tie.
      const have = entry.channels[name];
      if (!have || rank < have.rank) entry.channels[name] = { rank, score: item.score };
    };
    dense?.forEach((item, i) => {
      own.set(item.doc.id, wDense * item.score);
      note("dense", item, i + 1);
    });
    if (lexical && lexical.maxScore > 0) {
      lexical.items.forEach((item, i) => {
        own.set(item.doc.id, (own.get(item.doc.id) ?? floor) + ((1 - wDense) * item.score) / lexical.maxScore);
        note("lexical", item, i + 1);
      });
    }
    return { own, floor };
  });
  const weightSum = 1 + ALSO_WEIGHT * (phrasings.length - 1);
  for (const [id, entry] of byId) {
    totals.forEach(({ own, floor }, i) => {
      entry.score += ((i === 0 ? 1 : ALSO_WEIGHT) * (own.get(id) ?? floor)) / weightSum;
    });
    entry.fused = entry.score;
  }
  return [...byId.values()].sort((a, b) => b.score - a.score || compareDocs(a.doc, b.doc));
}
