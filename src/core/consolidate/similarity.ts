// Text similarity for consolidation. Pure functions over stemmed tokens; no model, no I/O.
import { tokenise } from "../search.ts";

const MONTHS = new Set([
  "january", "february", "march", "april", "june", "july", "august", "september", "october", "november", "december",
]); // "may" is left out: it is far more often a verb than a month, and dates carry digits anyway.

const NUMBER_WORDS = new Set([
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "hundred", "thousand", "million",
]);

// Contracted forms arrive as separate tokens ("doesn't" gives "doesn" and "t") because tokenise splits on punctuation.
const NEGATIONS = new Set([
  "not", "no", "never", "none", "nor", "neither", "without", "cannot", "doesn", "don", "isn", "aren", "won",
  "didn", "wasn", "weren", "hasn", "haven", "hadn", "wouldn", "shouldn", "couldn",
]);

/** A line prepared for comparison. */
export interface Prepared {
  /** Unique stemmed tokens. */
  set: Set<string>;
  /** Numbers, month names and number words: tokens that carry a value. */
  values: Set<string>;
  /** Tokens left once values and negations are removed: what the line is about. */
  content: Set<string>;
  negated: boolean;
  /** Normalised text (lower case, single spaces), for exact-duplicate grouping. Worked out when read. */
  readonly norm: string;
  grams?: Set<string>;
}

function normaliseToken(t: string): string {
  // "3rd" and "3" are the same value.
  return /^\d+(?:st|nd|rd|th)$/.test(t) ? t.replace(/(?:st|nd|rd|th)$/, "") : t;
}

/** `tokens`: tokenise(text), or its distinct tokens in the same order, when the caller has them already. */
export function prepare(text: string, tokens: Iterable<string> = tokenise(text)): Prepared {
  const set = new Set<string>();
  const values = new Set<string>();
  const content = new Set<string>();
  let negated = false;
  for (const raw of tokens) {
    const t = normaliseToken(raw);
    set.add(t);
    if (/\d/.test(t) || MONTHS.has(t) || NUMBER_WORDS.has(t)) values.add(t);
    else if (NEGATIONS.has(t)) negated = true;
    else content.add(t);
  }
  let norm: string | undefined;
  return {
    set,
    values,
    content,
    negated,
    get norm() {
      return (norm ??= text.trim().replace(/\s+/g, " ").toLowerCase());
    },
  };
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const t of small) if (large.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Character trigrams, taken per token (padded with spaces) so they never straddle two words. */
function grams(p: Prepared): Set<string> {
  if (p.grams) return p.grams;
  const out = new Set<string>();
  for (const t of p.set) {
    const padded = ` ${t} `;
    for (let i = 0; i + 3 <= padded.length; i++) out.add(padded.slice(i, i + 3));
  }
  p.grams = out;
  return out;
}

/** Sorensen-Dice coefficient over character trigrams: forgiving of spelling variants ("organise", "organize"). */
export function trigramDice(a: Prepared, b: Prepared): number {
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter++;
  return (2 * inter) / (ga.size + gb.size);
}

/**
 * Lexical similarity, 0 to 1: the mean of token Jaccard (shared words) and trigram Dice (shared
 * letter patterns). Jaccard alone punishes a spelling variant as a whole missing word; Dice alone
 * rewards lines that merely share a long common word. The mean needs both to agree.
 */
export function lexicalSimilarity(a: Prepared, b: Prepared): number {
  if (a.norm === b.norm) return 1;
  return (jaccard(a.set, b.set) + trigramDice(a, b)) / 2;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const t of a) if (!b.has(t)) return false;
  return true;
}

/**
 * True when two lines carry the same numbers, dates and negation. Two lines that differ here say
 * different things however much wording they share ("launches on 3 March" and "launches on 14 April",
 * "likes mornings" and "does not like mornings"), so they are never duplicates.
 */
export function sameValues(a: Prepared, b: Prepared): boolean {
  return a.negated === b.negated && sameSet(a.values, b.values);
}

/**
 * True when neither line contradicts the other: same negation, and one line's values are a subset of
 * the other's. "44 percent of testers dropped out" and "In October 2025, 44 percent of testers dropped
 * out" are compatible (one adds a date); "launches on 3 March" and "launches on 14 April" are not.
 * Used for reporting duplicates; patches only ever remove near-exact copies (see patch.ts).
 */
export function compatibleValues(a: Prepared, b: Prepared): boolean {
  if (a.negated !== b.negated) return false;
  const [small, large] = a.values.size <= b.values.size ? [a.values, b.values] : [b.values, a.values];
  for (const t of small) if (!large.has(t)) return false;
  return true;
}

/** Cosine similarity of two L2-normalised vectors. */
export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

/**
 * Every pair of sets whose Jaccard similarity is at least `minJaccard`, found without comparing all
 * pairs. This is the prefix filter: order each set's tokens rarest first; two sets with Jaccard at
 * least t must share a token within the first n - ceil(t * n) + 1 tokens of each. Only sets that
 * share such a rare token are compared, and each candidate is then verified exactly, so the result
 * is identical to the brute-force answer. Returns index pairs [i, j] with i < j.
 */
export function similarPairs(sets: readonly ReadonlySet<string>[], minJaccard: number): [number, number][] {
  const df = new Map<string, number>();
  for (const s of sets) for (const t of s) df.set(t, (df.get(t) ?? 0) + 1);
  const rarerFirst = (a: string, b: string): number => (df.get(a) ?? 0) - (df.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0);
  const index = new Map<string, number[]>();
  const out: [number, number][] = [];
  sets.forEach((set, i) => {
    const n = set.size;
    if (n === 0) return;
    const tokens = [...set].sort(rarerFirst);
    const prefix = tokens.slice(0, n - Math.ceil(minJaccard * n - 1e-9) + 1);
    const seen = new Set<number>();
    for (const t of prefix) {
      for (const j of index.get(t) ?? []) {
        if (seen.has(j)) continue;
        seen.add(j);
        const other = sets[j];
        if (!other) continue;
        // Length filter: Jaccard can never reach t when one set is shorter than t times the other.
        if (Math.min(n, other.size) < minJaccard * Math.max(n, other.size) - 1e-9) continue;
        if (jaccard(set, other) >= minJaccard - 1e-9) out.push([j, i]);
      }
    }
    for (const t of prefix) {
      const list = index.get(t);
      if (list) list.push(i);
      else index.set(t, [i]);
    }
  });
  return out;
}
