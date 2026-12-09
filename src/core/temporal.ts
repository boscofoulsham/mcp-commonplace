// Temporal facts (DESIGN 7.3): which lines are true on a given date. Pure date arithmetic, no LLM.
// Owner: lead (contract). The memory_supersede tool and as_of wiring live in src/core/tools.ts.
import type { FactLine } from "./types.ts";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** YYYY-MM-DD in UTC. */
export function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Whether a fact was current on `asOf` (YYYY-MM-DD).
 * Valid from `from`, else `at`, else forever; valid until `until` (exclusive), else open-ended.
 * memory_supersede always writes until together with superseded_by; see isLiveAt for lines that lack it.
 */
export function isCurrentAt(fact: Pick<FactLine, "at" | "from" | "until">, asOf: string): boolean {
  const start = fact.from ?? fact.at;
  if (start && start > asOf) return false;
  if (fact.until && fact.until <= asOf) return false;
  return true;
}

/**
 * isCurrentAt, plus: a line marked superseded_by with no until (hand-edited, or written by an older
 * tool) counts as ended, so a replaced value never shows as live.
 */
export function isLiveAt(fact: Pick<FactLine, "at" | "from" | "until" | "supersededBy">, asOf: string): boolean {
  if (fact.supersededBy && !fact.until) return false;
  return isCurrentAt(fact, asOf);
}

/** True when the line has been closed (until on or before asOf) or replaced. */
export function isHistorical(fact: Pick<FactLine, "at" | "from" | "until" | "supersededBy">, asOf: string): boolean {
  return Boolean(fact.supersededBy) || Boolean(fact.until && fact.until <= asOf);
}

/**
 * Current lines per key on `asOf`: for each key, the lines still current. More than one current
 * line for the same key is a conflict (consolidation reports it; memory_append returns a hint).
 */
export function currentByKey(facts: FactLine[], asOf: string): Map<string, FactLine[]> {
  const out = new Map<string, FactLine[]>();
  for (const f of facts) {
    if (!f.key || !isLiveAt(f, asOf)) continue;
    const list = out.get(f.key) ?? [];
    list.push(f);
    out.set(f.key, list);
  }
  return out;
}
