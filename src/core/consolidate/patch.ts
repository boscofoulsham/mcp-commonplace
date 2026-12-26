// Turns the safe part of a consolidation report into file edits for a human to review in a pull request.
// Everything here is deterministic and conservative: when in doubt a finding stays report-only.
import { bodyStartLine, computeLineId, formatFactLine, itemEnd, parseMemoryFile, validateBody } from "../format.ts";
import { scanPrivacy } from "../privacy.ts";
import { isFactStale } from "../staleness.ts";
import { MemoryError, type FactLine, type Snapshot } from "../types.ts";
import { dateOf } from "./index.ts";
import type { ChangePlan, ConsolidationReport, LineEdit, LineRef, ProposedChange, SkipCode, SkipReason } from "./types.ts";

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
type FileEdits = Map<number, { replacement: string | null; owner: Owner; edit: LineEdit }>;

/** The finding an edit belongs to: a conflict by topic key, a removed duplicate by "path:line". */
interface Owner {
  kind: "conflict" | "duplicate";
  id: string;
}

/**
 * The line as memory_supersede would write it: formatFactLine with the original metadata plus the
 * given changes. An explicit or de-duplicated id is kept; a computed id is left to recompute, so the
 * line keeps the id other lines refer to. So is the indent, which says what the line stands under.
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
  return (/^\s*/.exec(fact.raw)?.[0] ?? "") + formatFactLine(fact.text, fact.tag ?? "stated", meta);
}

const REASONS: Record<SkipCode, string> = {
  "different-files": "The lines are in different files, so you should choose where the fact belongs.",
  changed: "The memory has changed since this report was made, so run the tidy-up again.",
  untagged: "At least one line has no [stated], [observed] or [inferred] tag, so it is not safe to edit.",
  undated: "At least one line has no date, so there is no way to tell which is newest.",
  stale: "At least one line is past its review date and may be wrong, so it needs your judgement.",
  injection:
    "At least one line was flagged by the safety scan (it may hold a secret or read like an instruction to an AI), so it is left for you to read.",
  tie: "The two newest lines have the same date, so there is no single newest line to keep. You should choose.",
  "below-threshold": "The wording differs enough that you should decide.",
  "dense-only": "The lines were matched on meaning, not wording, so you should confirm they say the same thing.",
  "version-chain": "Another line points at this one as its older or newer version, so removing it would break the history.",
  "more-text": "At least one line has more text indented below it, so the lines may not say the same thing.",
  overlap: "Another change in this tidy-up already uses one of these lines, so this one is left for you.",
  "invalid-file": "The file does not pass the memory format checks as it stands, so it is left alone.",
};

const skip = (code: SkipCode): SkipReason => ({ code, text: REASONS[code] });

/** The edits as a list of files, for callers that do not need the reasons. */
export function proposeChanges(snapshot: Snapshot, report: ConsolidationReport, opts: { now: Date }): ProposedChange[] {
  return planChanges(snapshot, report, opts).changes;
}

export function planChanges(snapshot: Snapshot, report: ConsolidationReport, opts: { now: Date }): ChangePlan {
  const files = new Map<string, ParsedFile>();
  for (const f of snapshot.files) files.set(f.path, { content: f.content, parsed: parseMemoryFile(f.content) });
  const edits = new Map<string, FileEdits>();
  const conflictReasons = new Map<string, SkipReason>();
  const duplicateReasons = new Map<string, SkipReason>();

  const factFor = (ref: LineRef): FactLine | undefined => {
    const f = files.get(ref.path)?.parsed.facts.find((x) => x.line === ref.line);
    // The report must still describe this exact line; otherwise the snapshot has moved on.
    return f && f.id === ref.lineId ? f : undefined;
  };
  /** Injection-looking or stale lines are never edited: both need a person's judgement. */
  const untouchable = (ref: LineRef, fact: FactLine): SkipCode | undefined => {
    const file = files.get(ref.path);
    if (!file) return "changed";
    if (scanPrivacy(fact.raw, { path: ref.path }).length > 0) return "injection";
    return isFactStale(fact, file.parsed.frontmatter, ref.path, opts.now) ? "stale" : undefined;
  };
  const touched = (ref: LineRef): boolean => edits.get(ref.path)?.has(ref.line) ?? false;
  const put = (ref: LineRef, replacement: string | null, owner: Owner, edit: Omit<LineEdit, "line">): void => {
    const map = edits.get(ref.path) ?? new Map();
    map.set(ref.line, { replacement, owner, edit: { line: ref.line, ...edit } });
    edits.set(ref.path, map);
  };

  // 1. Same-key conflicts inside one file, where one line is clearly the newest.
  for (const conflict of report.conflicts) {
    const owner: Owner = { kind: "conflict", id: conflict.key };
    const refs = conflict.lines;
    const first = refs[0];
    const fail = (code: SkipCode): void => void conflictReasons.set(conflict.key, skip(code));
    if (!first || refs.some((r) => r.path !== first.path)) {
      fail("different-files");
      continue;
    }
    const facts = refs.map(factFor);
    if (facts.some((f) => !f)) {
      fail("changed");
      continue;
    }
    const live = facts as FactLine[];
    if (live.some((f) => !f.tag)) {
      fail("untagged");
      continue;
    }
    if (live.some((f) => !dateOf(f))) {
      fail("undated");
      continue;
    }
    const blocked = refs.map((r, i) => untouchable(r, live[i] as FactLine)).find((c) => c !== undefined);
    if (blocked) {
      fail(blocked);
      continue;
    }
    const order = live.map((f, i) => ({ f, ref: refs[i] as LineRef })).sort((a, b) => dateOf(b.f).localeCompare(dateOf(a.f)));
    const newest = order[0];
    const next = order[1];
    // A tie for newest is not a decision this pass can make.
    if (!newest || !next || dateOf(newest.f) === dateOf(next.f)) {
      fail("tie");
      continue;
    }
    // The newer value was true from its own start, so older lines end there and not today:
    // otherwise an as_of date between the two would see both values.
    const closeOn = dateOf(newest.f);
    for (const old of order.slice(1)) {
      put(old.ref, rewrite(old.f, { until: closeOn, supersededBy: newest.f.id }), owner, {
        kind: "closed",
        note: `closed on ${closeOn}, the day the newest line for ${conflict.key} starts, and marked as replaced by it`,
      });
    }
    put(newest.ref, rewrite(newest.f, { supersedes: newest.f.supersedes ?? next.f.id }), owner, {
      kind: "supersedes",
      note: `now records that it replaces ${order.length - 1} older ${order.length - 1 === 1 ? "line" : "lines"} for ${conflict.key}`,
    });
  }

  // 2. Near-exact duplicates: remove the lesser line of each pair.
  const winners = new Set<string>();
  const removed = new Set<string>();
  const idOf = (r: LineRef): string => `${r.path}:${r.line}`;
  for (const dup of report.duplicates) {
    const loserRef = dup.keep.path === dup.a.path && dup.keep.line === dup.a.line ? dup.b : dup.a;
    const id = idOf(loserRef);
    // The first reason found for a line stays; a later pair that does remove it clears it.
    const fail = (code: SkipCode): void => void (duplicateReasons.has(id) || duplicateReasons.set(id, skip(code)));
    if (dup.method === "dense") {
      fail("dense-only");
      continue;
    }
    if (dup.similarity < EDIT_LEXICAL_THRESHOLD) {
      fail("below-threshold");
      continue;
    }
    const loser = factFor(loserRef);
    const winner = factFor(dup.keep);
    if (!loser || !winner) {
      fail("changed");
      continue;
    }
    if (!loser.tag || !winner.tag) {
      fail("untagged");
      continue;
    }
    if ([loserRef, dup.keep].some((r) => itemEnd(files.get(r.path)!.content.split("\n"), r.line - 1) > r.line)) {
      fail("more-text");
      continue;
    }
    const blocked = untouchable(loserRef, loser) ?? untouchable(dup.keep, winner);
    if (blocked) {
      fail(blocked);
      continue;
    }
    if (touched(loserRef) || touched(dup.keep)) {
      fail("overlap");
      continue;
    }
    // Never leave a version chain pointing at a line that no longer exists.
    const file = files.get(loserRef.path);
    const chained = loser.supersedes || loser.supersededBy ||
      file?.parsed.facts.some((f) => f.supersedes === loser.id || f.supersededBy === loser.id);
    if (chained) {
      fail("version-chain");
      continue;
    }
    // With a chain of near-duplicates (A close to B, B close to C), keep what an earlier removal relied on.
    if (winners.has(id) || removed.has(idOf(dup.keep))) {
      fail("overlap");
      continue;
    }
    winners.add(idOf(dup.keep));
    removed.add(id);
    duplicateReasons.delete(id);
    put(loserRef, null, { kind: "duplicate", id }, {
      kind: "removed",
      note: `removed as a copy of ${dup.keep.path}:${dup.keep.line}`,
    });
  }

  const changes: ProposedChange[] = [];
  for (const [path, fileEdits] of [...edits].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const file = files.get(path);
    const change = file ? applyEdits(path, file.content, fileEdits) : null;
    if (change) {
      changes.push(change);
      continue;
    }
    // The file was already invalid, so nothing was written: say so against each finding.
    for (const { owner } of fileEdits.values()) {
      (owner.kind === "conflict" ? conflictReasons : duplicateReasons).set(owner.id, skip("invalid-file"));
    }
  }
  return { changes, conflictReasons, duplicateReasons };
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
