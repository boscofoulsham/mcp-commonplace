// Report shapes for the consolidation pass (DESIGN 7.6). Runtime-agnostic: no Node or Workers imports.

/** Points at one fact line. `lineId` is "file" for a file-level entry (a whole file past review). */
export interface LineRef {
  path: string;
  /** 1-based file line (1 for a file-level entry). */
  line: number;
  lineId: string;
  /** Full fact text without bullet, tag or metadata comment. */
  text: string;
  at?: string;
}

export type DuplicateMethod = "lexical" | "dense" | "both";

export interface DuplicatePair {
  a: LineRef;
  b: LineRef;
  /** Lexical score for "lexical" and "both" (0 to 1); embedding cosine for "dense". */
  similarity: number;
  method: DuplicateMethod;
  /** The better line to keep: stated over observed over inferred, newer over older, then longer. Always `a` or `b`. */
  keep: LineRef;
}

export interface KeyConflict {
  key: string;
  /** Two or more current lines with this key, in one file or across files, sorted by path and line. */
  lines: LineRef[];
}

export interface StaleItem {
  ref: LineRef;
  /** Plain-English reason, e.g. "areas/ facts are reviewed after 90 days; this line is from 2026-03-02." */
  reason: string;
}

export interface SupersedeCandidate {
  older: LineRef;
  newer: LineRef;
  /** Jaccard similarity of the two lines' subject words (everything except numbers, dates and negations). */
  similarity: number;
}

export interface ConsolidationStats {
  /** The day the pass ran for (YYYY-MM-DD, UTC). */
  today: string;
  files: number;
  /** Fact lines checked: current, not superseded and not in a History section. */
  currentLines: number;
  /** Pairs that reached the scoring step after blocking. */
  candidatePairs: number;
  /** Embedder model name, or null when the pass was lexical only. */
  embedder: string | null;
  lexicalThreshold: number;
  denseThreshold: number;
}

export interface ConsolidationReport {
  generatedAt: string;
  head: string;
  duplicates: DuplicatePair[];
  conflicts: KeyConflict[];
  stale: StaleItem[];
  supersedeCandidates: SupersedeCandidate[];
  stats: ConsolidationStats;
}

/** What one proposed edit does to one line of the file, for the report. `line` is the line number in `before`. */
export interface LineEdit {
  line: number;
  kind: "removed" | "closed" | "supersedes";
  /** Plain-English description, e.g. "closed on 2026-12-09, replaced by line L1a2b3c4d". */
  note: string;
}

/** One file the pull request changes. `before` and `after` are whole file contents. */
export interface ProposedChange {
  path: string;
  before: string;
  after: string;
  edits: LineEdit[];
}

/** Why a finding was left for a person. `text` finishes the sentence "No change:" in plain English. */
export type SkipCode =
  | "different-files"
  | "changed"
  | "untagged"
  | "undated"
  | "stale"
  | "injection"
  | "tie"
  | "below-threshold"
  | "dense-only"
  | "version-chain"
  | "more-text"
  | "overlap"
  | "invalid-file";

export interface SkipReason {
  code: SkipCode;
  text: string;
}

/**
 * What proposeChanges decided: the file edits, and for every conflict and every duplicate line it did
 * not edit the real reason why. Conflicts are keyed by topic key; duplicates by "path:line" of the
 * line that would have been removed.
 */
export interface ChangePlan {
  changes: ProposedChange[];
  conflictReasons: Map<string, SkipReason>;
  duplicateReasons: Map<string, SkipReason>;
}
