// Small numeric helpers shared by the suites. Averages of nothing are null, never 0: a missing
// number must not read as a measured zero.

export function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** num / den, or null when there is nothing to divide by. */
export function ratio(num: number, den: number): number | null {
  return den === 0 ? null : num / den;
}

/** Order-insensitive key for a pair of ids. */
export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export interface PrecisionRecall {
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
}

/** Precision and recall of a predicted set of keys against a gold set of keys. */
export function setPrecisionRecall(predicted: Iterable<string>, gold: Iterable<string>): PrecisionRecall {
  const p = new Set(predicted);
  const g = new Set(gold);
  let tp = 0;
  for (const k of p) if (g.has(k)) tp++;
  return { tp, fp: p.size - tp, fn: g.size - tp, precision: ratio(tp, p.size), recall: ratio(tp, g.size) };
}
