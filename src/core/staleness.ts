// Staleness (DESIGN 2.7): a line's age comes from its at: date, falling back to the file's updated date.
// Review windows depend on the section; a file's review_after date overrides the window.
import { sectionOf, type Section } from "./paths.ts";
import type { FactLine, Frontmatter, ParsedMemoryFile } from "./types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

const WINDOWS: Record<Section, number> = {
  profile: 365,
  preferences: 180,
  areas: 90,
  people: 365,
  topics: 180,
  projects: 180,
  evals: 365,
};

/** Default review window in days for a path. Project paths use their inner section's window. */
export function reviewWindowDays(path: string): number {
  return WINDOWS[sectionOf(path)];
}

/** Parses YYYY-MM-DD (optionally followed by a time) as a UTC date; undefined if invalid. */
export function parseDay(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!m) return undefined;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime()) || d.getUTCDate() !== Number(m[3])) return undefined;
  return d;
}

function olderThan(date: Date, days: number, now: Date): boolean {
  return now.getTime() - date.getTime() > days * DAY_MS;
}

/**
 * A fact is stale when the file's review_after date has passed and the fact is not newer than it,
 * or (without review_after) when its age exceeds the section's review window.
 * Facts with no date at all (no at:, no file updated) are not reported as stale.
 */
export function isFactStale(fact: Pick<FactLine, "at">, fm: Frontmatter, path: string, now: Date): boolean {
  const dated = parseDay(fact.at) ?? parseDay(fm.updated);
  const review = parseDay(fm.review_after);
  if (review) {
    if (now.getTime() <= review.getTime()) return false;
    return !dated || dated.getTime() <= review.getTime();
  }
  if (!dated) return false;
  return olderThan(dated, reviewWindowDays(path), now);
}

/**
 * A file is stale when review_after has passed and the file has not been updated since, or (without
 * review_after) when its updated date (or, if missing, its newest fact date) is older than the review window.
 */
export function isFileStale(parsed: ParsedMemoryFile, path: string, now: Date): boolean {
  const fm = parsed.frontmatter;
  let dated = parseDay(fm.updated);
  if (!dated) {
    for (const f of parsed.facts) {
      const d = parseDay(f.at);
      if (d && (!dated || d > dated)) dated = d;
    }
  }
  const review = parseDay(fm.review_after);
  if (review) {
    if (now.getTime() <= review.getTime()) return false;
    return !dated || dated.getTime() <= review.getTime();
  }
  if (!dated) return false;
  return olderThan(dated, reviewWindowDays(path), now);
}
