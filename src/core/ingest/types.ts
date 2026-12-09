// Contracts for `ingest` (DESIGN 7.11): notes in, a reviewable change set out. Owner: lead.
// Builders import these and must not edit this file; report needed changes instead.
// Runtime-agnostic: no Node or Workers imports.
import type { Provenance } from "../types.ts";

/** Which parser read the file. */
export type NoteFormat = "granola-api" | "granola-markdown" | "transcript" | "release-note" | "decision-note";

/** Who said a thing, from the note owner's point of view. */
export type Side = "me" | "them" | "unknown";

export interface NoteSection {
  /** Heading text as written ("Pilot scope"), or "" for text before any heading. */
  heading: string;
  /** One entry per bullet or paragraph, markdown markers and trailing note links removed. */
  items: string[];
}

export interface TranscriptTurn {
  side: Side;
  /** Display name when the note gives one ("Fiona Marsh"); absent for a bare "Them". */
  speaker?: string;
  text: string;
  /** ISO timestamp or "mm:ss" as written; absent when the format has none. */
  time?: string;
}

/** Every input format is parsed into this one shape; extraction only ever sees a NoteDoc. */
export interface NoteDoc {
  format: NoteFormat;
  /** Stable source id used in the `src:` metadata: "granola/<note id, lower-cased, '_' as '-'>" or "note/<slug of the file name>". */
  sourceId: string;
  title: string;
  /** YYYY-MM-DD the note was written or the meeting happened. */
  date: string;
  /** YYYY-MM-DD a decision note says the decision was taken, when that differs from `date`. */
  decidedAt?: string;
  /** The note owner (the person whose memory this is, or who wrote the note). */
  owner?: string;
  /**
   * Who wrote the note's text, when the note says so and it may not be the owner: an email's sender
   * ("Fiona Marsh <fiona@wellway.example>"). What the author writes takes the author's side.
   */
  author?: string;
  /**
   * Everyone the note gives an email address for, as "Name <email>", the owner first when known. Used
   * only to tell the owner's side from the other party's by domain; `attendees` keeps the plain names.
   */
  people?: string[];
  attendees: string[];
  /** AI summary or the note body, by heading. */
  sections: NoteSection[];
  /** The owner's own typed notes (Granola private notes), kept apart from the AI summary. */
  privateNotes: NoteSection[];
  transcript: TranscriptTurn[];
}

/** Where a candidate came from inside the note, so a reviewer can check it. */
export interface CandidateOrigin {
  part: "section" | "private" | "transcript";
  /** Section heading or speaker. */
  label: string;
  /** The source text the fact was taken from, verbatim (trimmed). */
  quote: string;
}

export interface Candidate {
  /** Short fact, written as it would be stored (one line, no tag, no comment). */
  text: string;
  /** stated: the note owner's side said or decided it; observed: reported by or about the other party. */
  provenance: Provenance;
  /** "granola/<id>" or "note/<slug>", copied from NoteDoc.sourceId. */
  source: string;
  /** YYYY-MM-DD the fact was true from: the decision date, else the note date. */
  asOf: string;
  /**
   * YYYY-MM-DD the fact takes effect, when its text names a start later than `asOf` ("from 1 January
   * 2027", "starting 1 December"). The plan writes it as from: and a supersede closes the old line on it.
   */
  effectiveFrom?: string;
  /**
   * Subject the extractor put in front of the note's words so the fact stands alone (a heading's
   * subject or a release's name), written as "<topic>: " at the start of `text`; absent when none was added.
   */
  topic?: string;
  origin: CandidateOrigin;
  /**
   * How the note presents the fact, which decides how much the plan may do with it by itself:
   * "record" (a summary bullet, a decision, a release item, the owner's typed notes), "conversation"
   * (a transcript sentence), "prose" (running text such as a release announcement's paragraphs) or
   * "background" (a decision note's context or reasons, history). Absent is read as "record".
   */
  basis?: CandidateBasis;
  /**
   * Set when the note passes the fact on second hand ("her contact told her", "apparently", the other
   * party talking about a third company): it is observed and can never replace a memory line.
   */
  secondHand?: boolean;
}

export type CandidateBasis = "record" | "conversation" | "prose" | "background";

/** Why a span of the note was not turned into a candidate. */
export type SkipKind = "hedge" | "action-item" | "chit-chat" | "question" | "injection" | "privacy" | "too-short" | "duplicate-in-note";

export interface Skipped {
  text: string;
  kind: SkipKind;
}

export type MatchClass = "duplicate" | "update" | "contradiction" | "new";

export interface MemoryRef {
  path: string;
  line: number;
  lineId: string;
  text: string;
  at?: string;
  key?: string;
}

export interface Match {
  candidate: Candidate;
  class: MatchClass;
  /** The memory line it duplicates, updates or contradicts; absent for "new". */
  memory?: MemoryRef;
  /** For "new": the file the fact should be appended to. */
  targetPath?: string;
  /**
   * For "new": what chose targetPath. "name": the fact names the file's subject (a person, project or
   * alias); "entity": memory's lines in that file name the same people or things; "nearby": the
   * closest memory lines are there; "word": a one-word common alias such as "hiring"; "none": no file fits.
   */
  targetBy?: "name" | "entity" | "nearby" | "word" | "none";
  /** Plain-English reason, shown to the reviewer. */
  reason: string;
  /** 0..1, how sure the matcher is; low-confidence updates are downgraded to contradictions for a human. */
  confidence: number;
  /**
   * Set when the class is right but an automatic edit would be unsafe (the old line says more than the
   * note covers, say): the plan lists the match for a human with this reason and edits nothing.
   */
  hold?: string;
}

/** One proposed edit; the only kinds ingest may make. Nothing is ever deleted or rewritten in place. */
export type ProposedEdit =
  | { kind: "append"; path: string; line: string; candidate: Candidate }
  | { kind: "supersede"; path: string; oldLineId: string; line: string; candidate: Candidate };

export interface ChangeSet {
  note: Pick<NoteDoc, "format" | "sourceId" | "title" | "date">;
  matches: Match[];
  skipped: Skipped[];
  edits: ProposedEdit[];
  /** Contradictions and low-confidence findings: listed for a human, never edited. */
  needsReview: Match[];
}

/** Turns a NoteDoc into candidates. The default is deterministic; a model-backed one runs only with model access. */
export interface Extractor {
  readonly name: string;
  extract(note: NoteDoc): Promise<{ candidates: Candidate[]; skipped: Skipped[] }>;
}
