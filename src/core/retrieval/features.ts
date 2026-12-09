// Ranking features applied after fusion and rerank (DESIGN 7.4): provenance, recency and staleness.
import { parseDay } from "../staleness.ts";
import { isoDay } from "../temporal.ts";
import type { ScoredDoc } from "../types.ts";
import { compareDocs } from "./corpus.ts";

export interface RankingConfig {
  /** Added to the score multiplier by provenance tag. */
  provenance: { stated: number; observed: number; inferred: number; untagged: number };
  /** Multiplier bonus for a line dated on the reference day; it halves every recencyHalfLifeDays. */
  recencyMax: number;
  recencyHalfLifeDays: number;
  /** Subtracted from the multiplier for a stale line (DESIGN 2.7). */
  stalePenalty: number;
}

/**
 * Ranking feature constants. Each result's score is multiplied by
 *   1 + provenance + recency - stale
 * (divided instead when a score is negative, so a bonus always raises it).
 *
 * Reasoning:
 * - These are tie-breakers. Fusion and rerank decide relevance; the features only order results
 *   the channels consider about equally good. With these values the multiplier lies between 0.98
 *   (untagged, undated, stale) and 1.025 (stated, dated today, fresh), so one result can overtake
 *   another only when their scores are within 4.6% of each other. In RRF terms that is a step of
 *   one or two places within one channel near the top (1/61 against 1/62 is 1.6%), while agreement
 *   between two channels (roughly double the score) can never be overturned.
 * - Provenance: stated (the user said it) above observed (evidence) above inferred (an agent's
 *   conclusion), as DESIGN 7.4 orders them. Untagged lines and file-level entries get nothing.
 * - Recency: the newer of two near-equal facts is more likely to be the current one. Measured from
 *   the line's at: date (else the file's updated date) to as_of (else today), half-life 180 days,
 *   so a year-old line keeps a quarter of the bonus. Future dates count as the reference day.
 * - Stale: a line past its review window should give way to a fresh one of equal relevance, but
 *   the penalty stays small because stale is not the same as wrong.
 */
export const RANKING: Readonly<RankingConfig> = Object.freeze({
  provenance: Object.freeze({ stated: 0.015, observed: 0.01, inferred: 0.005, untagged: 0 }),
  recencyMax: 0.01,
  recencyHalfLifeDays: 180,
  stalePenalty: 0.02,
});

const DAY_MS = 24 * 60 * 60 * 1000;

/** The multiplier for one result (see RANKING). */
export function featureMultiplier(r: ScoredDoc, reference: Date, cfg: RankingConfig = RANKING): number {
  const doc = r.doc;
  const prov = doc.tag ? cfg.provenance[doc.tag] : cfg.provenance.untagged;
  let recency = 0;
  const dated = parseDay(doc.at ?? doc.updated);
  if (dated && cfg.recencyMax !== 0 && cfg.recencyHalfLifeDays > 0) {
    const ageDays = Math.max(0, (reference.getTime() - dated.getTime()) / DAY_MS);
    recency = cfg.recencyMax * 0.5 ** (ageDays / cfg.recencyHalfLifeDays);
  }
  return 1 + prov + recency - (doc.stale ? cfg.stalePenalty : 0);
}

/**
 * Applies the ranking features and re-sorts: adjusted score, then fused score, then path and line.
 * Returns new ScoredDoc objects; `fused` is kept (or set from the incoming score) for explanations.
 */
export function applyRankingFeatures(
  results: ScoredDoc[],
  opts: { now: Date; asOf?: string; ranking?: RankingConfig },
): ScoredDoc[] {
  const reference = parseDay(opts.asOf ?? isoDay(opts.now)) ?? opts.now;
  const cfg = opts.ranking ?? RANKING;
  const worst = 1 + Math.min(...Object.values(cfg.provenance)) + Math.min(0, cfg.recencyMax) - cfg.stalePenalty;
  if (!(worst > 0)) throw new RangeError("applyRankingFeatures: the ranking multiplier must stay above 0 for every result.");
  return results
    .map((r) => {
      const m = featureMultiplier(r, reference, cfg);
      return { ...r, channels: { ...r.channels }, fused: r.fused ?? r.score, score: r.score >= 0 ? r.score * m : r.score / m };
    })
    .sort((a, b) => b.score - a.score || (b.fused ?? 0) - (a.fused ?? 0) || compareDocs(a.doc, b.doc));
}
