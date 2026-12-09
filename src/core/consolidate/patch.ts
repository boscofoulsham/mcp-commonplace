// Turns the safe part of a consolidation report into file edits for a human to review in a pull request.
// Everything here is deterministic and conservative: when in doubt a finding stays report-only.
import { bodyStartLine, computeLineId, formatFactLine, parseMemoryFile, validateBody } from "../format.ts";
import { scanPrivacy } from "../privacy.ts";
import { isFactStale } from "../staleness.ts";
import { isoDay } from "../temporal.ts";
import { MemoryError, type FactLine, type Snapshot } from "../types.ts";
import { dateOf } from "./index.ts";
import type { ConsolidationReport, LineEdit, LineRef, ProposedChange } from "./types.ts";

/**
 * A duplicate is only removed automatically when the lexical score is at least this high, which with
 * the number and negation guard means the lines differ only in case, punctuation, plurals or filler
 * words. Looser pairs are reported for a person to judge. Dense-only pairs are never edited:
 * an embedding says "close in meaning", not "same words", and a person should confirm that.
 */
export const EDIT_LEXICAL_THRESHOLD = 0.95;

const CONSOLIDATE_CLIENT = "consolidate";

interface ParsedFile {
  content: string;
  parsed: ReturnType<typeof parseMemoryFile>;
}

/** Edits for one file: 1-based line number to a replacement line, or null to remove the line. */
type FileEdits = Map<number, { replacement: string | null; edit: LineEdit }>;

/**
 * The line as memory_supersede would write it: formatFactLine with the original metadata plus the
 * given changes. An explicit or de-duplicated id is kept; a computed id is left to recompute, so the
 * line keeps the id other lines refer to.
 */
function rewrite(fact: FactLine, change: { until?: string; supersededBy?: string; supersedes?: string }): string {
  const meta: Parameters<typeof formatFactLine>[2] = { by: fact.by ?? CONSOLIDATE_CLIENT, at: fact.at ?? "" };
  if (fact.id !== computeLineId(fact.text, fact.at)) meta.id = fact.id;
  if (fact.key) meta.key = fact.key;
  if (fact.from) meta.from = fact.from;
  const until = change.until ?? fact.until;
  if (until) meta.until = until;
  const supersedes = change.supersedes ?? fact.supersedes;
  if (supersedes) meta.supersedes = supersedes;
  const supersededBy = change.supersededBy ?? fact.supersededBy;
  if (supersededBy) meta.superseded_by = supersededBy;
  // fact.tag is non-null: callers skip untagged lines.
  return formatFactLine(fact.text, fact.tag ?? "stated", meta);
}

export function proposeChanges(snapshot: Snapshot, report: ConsolidationReport, opts: { now: Date }): ProposedChange[] {
  const today = isoDay(opts.now);
  const files = new Map<string, ParsedFile>();
  for (const f of snapshot.files) files.set(f.path, { content: f.content, parsed: parseMemoryFile(f.content) });
  const edits = new Map<string, FileEdits>();

  const factFor = (ref: LineRef): FactLine | undefined => {
    const f = files.get(ref.path)?.parsed.facts.find((x) => x.line === ref.line);
    // The report must still describe this exact line; otherwise the snapshot has moved on.
    return f && f.id === ref.lineId ? f : undefined;
  };
  /** Injection-looking or stale lines are never edited: both need a person's judgement. */
  const untouchable = (ref: LineRef, fact: FactLine): boolean => {
    const file = files.get(ref.path);
    if (!file) return true;
    if (scanPrivacy(fact.raw, { path: ref.path }).length > 0) return true;
    return isFactStale(fact, file.parsed.frontmatter, ref.path, opts.now);
  };
  const touched = (ref: LineRef): boolean => edits.get(ref.path)?.has(ref.line) ?? false;
  const put = (ref: LineRef, replacement: string | null, edit: Omit<LineEdit, "line">): void => {
    const map = edits.get(ref.path) ?? new Map();
    map.set(ref.line, { replacement, edit: { line: ref.line, ...edit } });
    edits.set(ref.path, map);
  };

  // 1. Same-key conflicts inside one file, where one line is clearly the newest.
  for (const conflict of report.conflicts) {
    const refs = conflict.lines;
    const first = refs[0];
    if (!first || refs.some((r) => r.path !== first.path)) continue;
    const facts = refs.map(factFor);
    if (facts.some((f) => !f || !f.tag || !dateOf(f))) continue;
    const live = facts as FactLine[];
    if (refs.some((r, i) => untouchable(r, live[i] as FactLine))) continue;
    const order = live.map((f, i) => ({ f, ref: refs[i] as LineRef })).sort((a, b) => dateOf(b.f).localeCompare(dateOf(a.f)));
    const newest = order[0];
    const next = order[1];
    // A tie for newest is not a decision this pass can make.
    if (!newest || !next || dateOf(newest.f) === dateOf(next.f)) continue;
    for (const old of order.slice(1)) {
      put(old.ref, rewrite(old.f, { until: today, supersededBy: newest.f.id }), {
        kind: "closed",
        note: `closed on ${today} and marked as replaced by the newer line for ${conflict.key}`,
      });
    }
    put(newest.ref, rewrite(newest.f, { supersedes: newest.f.supersedes ?? next.f.id }), {
      kind: "supersedes",
      note: `now records that it replaces ${order.length - 1} older ${order.length - 1 === 1 ? "line" : "lines"} for ${conflict.key}`,
    });
  }

  // 2. Near-exact duplicates: remove the lesser line of each pair.
  const winners = new Set<string>();
  const removed = new Set<string>();
  const idOf = (r: LineRef): string => `${r.path}:${r.line}`;
  for (const dup of report.duplicates) {
    if (dup.method === "dense" || dup.similarity < EDIT_LEXICAL_THRESHOLD) continue;
    const loserRef = dup.keep.path === dup.a.path && dup.keep.line === dup.a.line ? dup.b : dup.a;
    const loser = factFor(loserRef);
    const winner = factFor(dup.keep);
    if (!loser || !winner || !loser.tag || !winner.tag) continue;
    if (untouchable(loserRef, loser) || untouchable(dup.keep, winner)) continue;
    if (touched(loserRef) || touched(dup.keep)) continue;
    // Never leave a version chain pointing at a line that no longer exists.
    const file = files.get(loserRef.path);
    const chained = loser.supersedes || loser.supersededBy ||
      file?.parsed.facts.some((f) => f.supersedes === loser.id || f.supersededBy === loser.id);
    if (chained) continue;
    // With a chain of near-duplicates (A close to B, B close to C), keep what an earlier removal relied on.
    if (winners.has(idOf(loserRef)) || removed.has(idOf(dup.keep))) continue;
    winners.add(idOf(dup.keep));
    removed.add(idOf(loserRef));
    put(loserRef, null, {
      kind: "removed",
      note: `removed as a copy of ${dup.keep.path}:${dup.keep.line}`,
    });
  }

  return [...edits]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([path, fileEdits]) => {
      const file = files.get(path);
      return file ? [applyEdits(path, file.content, fileEdits)] : [];
    })
    .filter((c): c is ProposedChange => c !== null);
}

/** Whether a file is well formed enough that a failed check afterwards can only be our fault. */
function wellFormed(content: string): boolean {
  try {
    const parsed = parseMemoryFile(content, { strict: true });
    validateBody(parsed.body, bodyStartLine(content) - 1);
    return true;
  } catch {
    return false;
  }
}

function applyEdits(path: string, before: string, fileEdits: FileEdits): ProposedChange | null {
  // A file that was already invalid is left alone: we could not tell our mistakes from the existing ones.
  if (!wellFormed(before)) return null;
  const out: string[] = [];
  before.split("\n").forEach((line, i) => {
    const e = fileEdits.get(i + 1);
    if (!e) out.push(line);
    else if (e.replacement !== null) out.push(line.endsWith("\r") ? `${e.replacement}\r` : e.replacement);
  });
  const after = out.join("\n");
  if (!wellFormed(after)) {
    throw new MemoryError("INVALID_FORMAT", `The proposed edit to ${path} would not be a valid memory file.`, {
      hint: "This is a bug in consolidation; no changes were written.",
    });
  }
  return { path, before, after, edits: [...fileEdits.values()].map((e) => e.edit).sort((a, b) => a.line - b.line) };
}
