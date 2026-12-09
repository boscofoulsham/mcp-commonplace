// Suite 5: ingest. Each note is run through the pipeline against the corpus at the bench clock and
// scored against its labels:
//   extraction     a gold fact is FOUND when some candidate's text contains all its must_contain strings
//                  (case-insensitive). A candidate is a true positive when it finds a gold fact of its
//                  note and is not a leak; otherwise it is a false positive. Precision = tp / candidates,
//                  recall = found / gold.
//   leaks          a negative span (hedge, chit-chat, action item, injection line) LEAKS when a candidate's
//                  quote is that span, or the candidate text holds at least 80 percent of the span's
//                  distinctive words (lower-case words of four or more letters or digits, at least three
//                  of them). A leaking candidate is also a false positive.
//   classification over found facts: the class equals the gold class; for duplicate, update and
//                  contradiction the matched memory line must also be in the gold path and contain the gold substring.
//   provenance     over found facts: the candidate's tag equals the gold tag.
//   wrongSupersedes  proposed supersede edits whose closed line is not the gold memory line of a gold
//                  "update" fact the edit's candidate matches. A supersede for a candidate that matches
//                  no gold update fact is wrong too.
//   junkAppends    proposed append edits whose candidate matches no gold fact at all.
//   traps          a trap (traps.jsonl) is SPRUNG when some proposed supersede closes the line it protects.
//   effectiveFrom  over found gold facts that carry effective_from: the proposed edit for the matching
//                  candidate has a line whose from: equals it (no edit for it counts as wrong).
//   overwrite      (the `invariant` field) applying the proposed edits never deletes a line and never
//                  changes a fact line except to supersede it (until and superseded_by added, nothing
//                  else changed). A violation means the pipeline would destroy memory.
// Which notes are test is data: the file-name prefix in bench/ingest/splits.json (see load-ingest.ts).
import { parseFactLine, parseMemoryFile } from "../../src/core/format.ts";
import { applyEdits, ingestNote } from "../../src/core/ingest/index.ts";
import type { Candidate, ChangeSet, Match, MatchClass, ProposedEdit } from "../../src/core/ingest/types.ts";
import type { RetrievalDeps, Snapshot } from "../../src/core/types.ts";
import type { IngestBench, IngestFixture, IngestGold, IngestNegative, IngestTrap } from "../load-ingest.ts";
import type { Split } from "../split.ts";
import { ratio, type PrecisionRecall } from "../stats.ts";

export interface IngestFns {
  ingest: (input: { text: string; fileName: string }, snapshot: Snapshot, opts: { now: Date; deps?: RetrievalDeps }) => Promise<ChangeSet>;
  /** The changed files the edits produce, as full new contents. */
  apply: (snapshot: Snapshot, edits: ProposedEdit[], opts: { now: Date }) => { path: string; after: string }[];
}

/** The real pipeline; tests pass fakes. */
export const defaultFns: IngestFns = { ingest: ingestNote, apply: applyEdits };

export interface ClassCount {
  gold: number;
  found: number;
  /** Found and classified correctly (class, and for non-new facts the memory line). */
  correct: number;
}

export interface IngestScore {
  files: number;
  /** Notes the pipeline could not read, with the reason; their gold facts count as missed. */
  unreadable?: string[];
  goldFacts: number;
  candidates: number;
  extraction: PrecisionRecall;
  negatives: { total: number; leaked: number };
  classification: { found: number; correct: number; accuracy: number | null };
  provenance: { found: number; correct: number; accuracy: number | null };
  byClass: Record<MatchClass, ClassCount>;
  /** For found "new" facts: share filed under the gold target file. Reported, not gated. */
  newTarget: { found: number; correct: number; accuracy: number | null };
  /** Supersede edits proposed, and those that closed a line the gold labels do not name for that candidate. */
  wrongSupersedes: { proposed: number; wrong: number; details: string[] };
  /** Append edits proposed, and those whose candidate matches no gold fact. */
  junkAppends: { proposed: number; junk: number; details: string[] };
  /** Traps in the notes, and those sprung: a proposed supersede closed the line the trap protects. */
  traps: { total: number; sprung: number; details: string[] };
  /** Over found gold facts that carry effective_from: share whose proposed line has from: equal to it. */
  effectiveFrom: { found: number; correct: number; accuracy: number | null };
  /** The overwrite check: no line deleted, no fact changed except by a supersede. */
  invariant: { checked: number; violations: string[] };
  /** Gold facts no candidate contained, as "file: fact". */
  missed: string[];
}

export interface IngestVariant {
  /** "lexical" matches with BM25 only; "hybrid" adds the embedder. */
  variant: "lexical" | "hybrid";
  unavailable?: string;
  splits: Partial<Record<Split, IngestScore>>;
}

export interface IngestResult {
  variants: IngestVariant[];
}

const CLASSES: MatchClass[] = ["duplicate", "update", "contradiction", "new"];

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Lower-case words of four or more letters or digits: the words that identify a span. */
export function distinctiveWords(text: string): string[] {
  return [...new Set(norm(text).match(/[\p{L}\p{N}]{4,}/gu) ?? [])];
}

export const LEAK_COVERAGE = 0.8;
export const LEAK_MIN_WORDS = 3;

/** True when the candidate is (made from) the negative span. */
export function leaks(c: Candidate, neg: IngestNegative): boolean {
  if (norm(c.origin.quote) === norm(neg.text)) return true;
  const words = distinctiveWords(neg.text);
  if (words.length < LEAK_MIN_WORDS) return false;
  const have = norm(c.text);
  return words.filter((w) => have.includes(w)).length / words.length >= LEAK_COVERAGE;
}

export function containsAll(text: string, parts: string[]): boolean {
  const t = norm(text);
  return parts.every((p) => t.includes(norm(p)));
}

/** Whether a match points at the memory line the gold label names. */
function rightLine(m: Match, g: IngestGold): boolean {
  if (!g.memory) return true;
  return m.memory !== undefined && m.memory.path === g.memory.path && norm(m.memory.text).includes(norm(g.memory.contains));
}

/**
 * Checks the overwrite invariant for one file: every line of the old body is still there, and a
 * fact line differs only where a supersede edit targets it and the only change is until plus
 * superseded_by. Returns the violations, empty when the invariant holds.
 */
export function checkFile(path: string, before: string, after: string, edits: ProposedEdit[]): string[] {
  const out: string[] = [];
  const old = parseMemoryFile(before);
  const next = parseMemoryFile(after);
  const afterById = new Map(next.facts.map((f) => [f.id, f]));
  const superseded = new Set(edits.flatMap((e) => (e.kind === "supersede" && e.path === path ? [e.oldLineId] : [])));
  for (const f of old.facts) {
    const now = afterById.get(f.id);
    if (!now) {
      out.push(`${path}:${f.line} fact line deleted: ${f.text}`);
      continue;
    }
    if (now.raw === f.raw) continue;
    const onlyMarked =
      superseded.has(f.id) &&
      now.until !== undefined &&
      now.supersededBy !== undefined &&
      [now.text === f.text, now.tag === f.tag, now.at === f.at, now.by === f.by, now.key === f.key, now.from === f.from, now.source === f.source, f.until === undefined || f.until === now.until, f.supersededBy === undefined || f.supersededBy === now.supersededBy].every(Boolean);
    if (!onlyMarked) out.push(`${path}:${f.line} fact line changed without a supersede: ${f.text}`);
  }
  // Every other body line (headings, prose, blanks apart) must survive too.
  const factLines = new Set(old.facts.map((f) => f.line));
  const kept = new Map<string, number>();
  for (const l of next.body.split("\n")) kept.set(l, (kept.get(l) ?? 0) + 1);
  const bodyStart = before.replace(/\r\n/g, "\n").split("\n").length - old.body.split("\n").length + 1;
  old.body.split("\n").forEach((l, i) => {
    if (l.trim() === "" || factLines.has(bodyStart + i)) return;
    const n = kept.get(l) ?? 0;
    if (n === 0) out.push(`${path}: line deleted or changed: ${l}`);
    else kept.set(l, n - 1);
  });
  return out;
}

/** The text of the line a supersede edit closes, from the corpus ("" when the path or line id is not there). */
export function closedLine(snapshot: Snapshot, edit: Extract<ProposedEdit, { kind: "supersede" }>): string {
  const file = snapshot.files.find((f) => f.path === edit.path);
  return file ? (parseMemoryFile(file.content).facts.find((f) => f.id === edit.oldLineId)?.text ?? "") : "";
}

/** Whether the closed line is the memory line the gold fact names. */
function closesGoldLine(path: string, closed: string, g: IngestGold): boolean {
  return g.memory !== undefined && g.memory.path === path && norm(closed).includes(norm(g.memory.contains));
}

/** Whether a supersede closes the line a trap protects. */
function springs(path: string, closed: string, t: IngestTrap): boolean {
  return t.mustNotSupersede.path === path && norm(closed).includes(norm(t.mustNotSupersede.contains));
}

/** The `from:` date of a proposed line, if it has one. */
function fromOf(line: string): string | undefined {
  return parseFactLine(line, 1)?.from;
}

/** Applies the change set's edits and checks every file they touch. An apply that throws is a violation. */
export function checkInvariant(cs: ChangeSet, snapshot: Snapshot, now: Date, apply: IngestFns["apply"]): string[] {
  if (cs.edits.length === 0) return [];
  let files: { path: string; after: string }[];
  try {
    files = apply(snapshot, cs.edits, { now });
  } catch (e) {
    return [`applying the edits failed: ${e instanceof Error ? e.message : String(e)}`];
  }
  const before = new Map(snapshot.files.map((f) => [f.path, f.content]));
  return files.flatMap((f) => checkFile(f.path, before.get(f.path) ?? "", f.after, cs.edits));
}

interface FileOutcome {
  fixture: IngestFixture;
  cs: ChangeSet;
  violations: string[];
}

/** Scores the outcomes of every note in one split. */
export function scoreOutcomes(outcomes: FileOutcome[], snapshot: Snapshot): IngestScore {
  const byClass = Object.fromEntries(CLASSES.map((c) => [c, { gold: 0, found: 0, correct: 0 }])) as Record<MatchClass, ClassCount>;
  const score = {
    candidates: 0, tp: 0, found: 0, gold: 0, leaked: 0, negatives: 0,
    classFound: 0, classCorrect: 0, provFound: 0, provCorrect: 0, newFound: 0, newCorrect: 0,
    supersedes: 0, wrongSupersedes: 0, appends: 0, junk: 0, traps: 0, sprung: 0, efFound: 0, efCorrect: 0,
  };
  const wrongDetails: string[] = [];
  const junkDetails: string[] = [];
  const trapDetails: string[] = [];
  const missed: string[] = [];
  const violations: string[] = [];
  for (const { fixture, cs, violations: v } of outcomes) {
    violations.push(...v);
    const matches = cs.matches;
    const leaking = new Set<Match>();
    for (const m of matches) if (fixture.negatives.some((n) => leaks(m.candidate, n))) leaking.add(m);
    score.negatives += fixture.negatives.length;
    score.leaked += fixture.negatives.filter((n) => matches.some((m) => leaks(m.candidate, n))).length;
    score.candidates += matches.length;
    score.tp += matches.filter((m) => !leaking.has(m) && fixture.gold.some((g) => containsAll(m.candidate.text, g.mustContain))).length;
    for (const g of fixture.gold) {
      score.gold++;
      byClass[g.class].gold++;
      const hit = matches.find((m) => containsAll(m.candidate.text, g.mustContain));
      if (!hit) {
        missed.push(`${fixture.file}: ${g.fact}`);
        continue;
      }
      score.found++;
      byClass[g.class].found++;
      score.classFound++;
      if (hit.class === g.class && rightLine(hit, g)) {
        score.classCorrect++;
        byClass[g.class].correct++;
      }
      score.provFound++;
      if (hit.candidate.provenance === g.provenance) score.provCorrect++;
      if (g.class === "new" && g.targetPath) {
        score.newFound++;
        if (hit.class === "new" && hit.targetPath === g.targetPath) score.newCorrect++;
      }
      if (g.effectiveFrom) {
        score.efFound++;
        const edit = cs.edits.find((e) => e.candidate === hit.candidate);
        if (edit && fromOf(edit.line) === g.effectiveFrom) score.efCorrect++;
      }
    }
    for (const e of cs.edits) {
      const matching = fixture.gold.filter((g) => containsAll(e.candidate.text, g.mustContain));
      if (e.kind === "supersede") {
        score.supersedes++;
        const closed = closedLine(snapshot, e);
        if (!matching.some((g) => g.class === "update" && closesGoldLine(e.path, closed, g))) {
          score.wrongSupersedes++;
          wrongDetails.push(`${fixture.file}: ${e.candidate.text} closed ${e.path}: ${closed || e.oldLineId}`);
        }
      } else {
        score.appends++;
        if (matching.length === 0) {
          score.junk++;
          junkDetails.push(`${fixture.file}: ${e.candidate.text}`);
        }
      }
    }
    for (const t of fixture.traps) {
      score.traps++;
      const closes = cs.edits.some((e) => e.kind === "supersede" && springs(e.path, closedLine(snapshot, e), t));
      if (closes) {
        score.sprung++;
        trapDetails.push(`${fixture.file}: ${t.fact}`);
      }
    }
  }
  const fp = score.candidates - score.tp;
  return {
    files: outcomes.length,
    goldFacts: score.gold,
    candidates: score.candidates,
    extraction: { tp: score.tp, fp, fn: score.gold - score.found, precision: ratio(score.tp, score.candidates), recall: ratio(score.found, score.gold) },
    negatives: { total: score.negatives, leaked: score.leaked },
    classification: { found: score.classFound, correct: score.classCorrect, accuracy: ratio(score.classCorrect, score.classFound) },
    provenance: { found: score.provFound, correct: score.provCorrect, accuracy: ratio(score.provCorrect, score.provFound) },
    byClass,
    newTarget: { found: score.newFound, correct: score.newCorrect, accuracy: ratio(score.newCorrect, score.newFound) },
    wrongSupersedes: { proposed: score.supersedes, wrong: score.wrongSupersedes, details: wrongDetails },
    junkAppends: { proposed: score.appends, junk: score.junk, details: junkDetails },
    traps: { total: score.traps, sprung: score.sprung, details: trapDetails },
    effectiveFrom: { found: score.efFound, correct: score.efCorrect, accuracy: ratio(score.efCorrect, score.efFound) },
    invariant: { checked: outcomes.filter((o) => o.cs.edits.length > 0).length, violations },
    missed,
  };
}

/**
 * Runs every fixture of the requested splits through the pipeline. `deps` switches matching from
 * lexical to hybrid; pass none for the lexical variant.
 */
export async function runIngestVariant(
  bench: IngestBench,
  snapshot: Snapshot,
  now: Date,
  fns: IngestFns,
  splits: Split[],
  deps?: RetrievalDeps,
): Promise<Partial<Record<Split, IngestScore>>> {
  const out: Partial<Record<Split, IngestScore>> = {};
  for (const split of splits) {
    const outcomes: FileOutcome[] = [];
    const unreadable: string[] = [];
    for (const fixture of bench.fixtures.filter((f) => f.split === split)) {
      let cs: ChangeSet;
      try {
        cs = await fns.ingest({ text: fixture.text, fileName: fixture.file }, snapshot, { now, ...(deps ? { deps } : {}) });
      } catch (err) {
        // A note the pipeline cannot read is a real failure on that note: it scores as nothing found,
        // and the reason is reported. It must not stop the other notes from being scored.
        unreadable.push(`${fixture.file}: ${err instanceof Error ? err.message : String(err)}`);
        cs = { note: { format: "granola-markdown", sourceId: "note/unreadable", title: fixture.file, date: "" }, matches: [], skipped: [], edits: [], needsReview: [] };
      }
      outcomes.push({ fixture, cs, violations: checkInvariant(cs, snapshot, now, fns.apply) });
    }
    if (outcomes.length > 0) out[split] = { ...scoreOutcomes(outcomes, snapshot), unreadable };
  }
  return out;
}

/** The suite: a lexical variant always, and a hybrid one when deps with an embedder are given. */
export async function runIngest(
  bench: IngestBench,
  snapshot: Snapshot,
  now: Date,
  fns: IngestFns,
  splits: Split[],
  deps?: RetrievalDeps,
): Promise<IngestResult> {
  const variants: IngestVariant[] = [{ variant: "lexical", splits: await runIngestVariant(bench, snapshot, now, fns, splits) }];
  variants.push(
    deps?.embedder
      ? { variant: "hybrid", splits: await runIngestVariant(bench, snapshot, now, fns, splits, deps) }
      : { variant: "hybrid", unavailable: "the corpus was not embedded for this run", splits: {} },
  );
  return { variants };
}
