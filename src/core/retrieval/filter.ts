// Prefix and temporal filtering of the corpus (DESIGN 7.3 and 7.4), applied before any channel runs
// so superseded and expired lines never compete for a place in the results.
import { entryKind } from "../paths.ts";
import { isCurrentAt, isIsoDate, isoDay } from "../temporal.ts";
import { MemoryError, type RetrievalDoc, type RetrievalQuery } from "../types.ts";

/** Distinct filters remembered per corpus. Few: each holds an array and a word index of its own, up to 4 MB for a memory of 800 KB. */
const FILTER_CACHE_SIZE = 4;

const filterCache = new WeakMap<RetrievalDoc[], Map<string, RetrievalDoc[]>>();

export type CorpusFilter = Pick<RetrievalQuery, "prefix" | "asOf" | "includeHistory" | "kinds" | "now">;

/**
 * Whether a doc survives the temporal filter on `asOf`. File-level docs always do (a file has no
 * validity window). A line must be current on asOf (DESIGN 7.3), and a superseded line only counts
 * when it carries an until after asOf: asking about a date before the change still finds the old
 * value, while a superseded line with no until is treated as ended.
 */
export function isVisibleAt(doc: RetrievalDoc, asOf: string): boolean {
  if (doc.fileLevel) return true;
  if (!isCurrentAt(doc, asOf)) return false;
  return !doc.supersededBy || (doc.until !== undefined && asOf < doc.until);
}

/**
 * Docs under `prefix` that are visible on `asOf` (default: today, from `now`), or all docs under
 * the prefix when includeHistory is true; only entries of the given `kinds` when set.
 *
 * The result is memoised per corpus and filter, and the corpus itself is returned when nothing is
 * filtered out, so repeated searches hand the retrievers the same array and reuse its cached
 * lexical index. Throws INVALID_FORMAT for an asOf that is not a real YYYY-MM-DD date, because
 * comparing it as a string would silently give wrong answers.
 */
export function filterCorpus(corpus: RetrievalDoc[], q: CorpusFilter): RetrievalDoc[] {
  if (q.asOf !== undefined && !isIsoDate(q.asOf)) {
    throw new MemoryError("INVALID_FORMAT", `as_of "${q.asOf.slice(0, 40)}" is not a date.`, {
      hint: "Give as_of as YYYY-MM-DD, e.g. 2026-12-09.",
    });
  }
  const asOf = q.asOf ?? isoDay(q.now);
  const prefix = q.prefix ?? "";
  const history = q.includeHistory === true;
  const kinds = q.kinds && q.kinds.length > 0 && q.kinds.length < 3 ? new Set(q.kinds) : undefined;
  const key = `${prefix}\u0000${history ? "*" : asOf}\u0000${kinds ? [...kinds].sort().join(",") : "*"}`;

  let memo = filterCache.get(corpus);
  const hit = memo?.get(key);
  if (memo && hit) {
    memo.delete(key);
    memo.set(key, hit);
    return hit;
  }

  const kept = corpus.filter(
    (d) => d.path.startsWith(prefix) && (history || isVisibleAt(d, asOf)) && (!kinds || kinds.has(entryKind(d.path) ?? "memory")),
  );
  const result = kept.length === corpus.length ? corpus : (Object.freeze(kept) as RetrievalDoc[]);
  if (!memo) {
    memo = new Map();
    filterCache.set(corpus, memo);
  }
  memo.set(key, result);
  while (memo.size > FILTER_CACHE_SIZE) memo.delete(memo.keys().next().value as string);
  return result;
}
