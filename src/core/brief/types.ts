// Shapes for memory_brief (docs/v3-contracts.md, C). Runtime-agnostic.
import type { Run } from "../runs/types.ts";
import type { Provenance } from "../types.ts";

export interface BriefItem {
  /** The whole fact: never cut. Only a phone number or email address may be replaced (see contact_not_shown). */
  text: string;
  path: string;
  line: number;
  /** Line id, as memory_supersede takes it. */
  id: string;
  /** YYYY-MM-DD the fact was recorded; null when the line has no date. */
  at: string | null;
  tag: Provenance | null;
  /** Why this line is in the brief, in a few words. */
  why: string;
  /** Past its review date: likely fine, but confirm before relying on it. */
  stale: boolean;
  /** Headings above the line, outermost first: "Hull Textiles > Terms". They often name what the line is about. */
  section?: string;
  /** YYYY-MM-DD the fact stops being true, when that is already known. */
  until?: string;
  /** What replaces it, from which day. Not true yet. */
  planned?: { text: string; from: string; path: string; line: number; id: string; wrapped_text_may_belong_to?: string }[];
  /** YYYY-MM-DD, the last day in the line: it was ahead when the line was recorded, and is now behind today, like every other day in it. */
  date_passed?: string;
  /** A phone number or email address in the line was replaced by a note, because the task is not about reaching anyone. */
  contact_not_shown?: true;
  /** "path:line" of the replaced line right above, when an older version may have split this wrapped text from it. */
  wrapped_text_may_belong_to?: string;
  /** "path:line" of the closed line this text stands directly under without an indent. It may be the end of that line. */
  may_belong_to_closed_line?: string;
  /** "path:line" of a newer line that may give a newer value. A guess from wording: this line is still current. */
  may_be_replaced_by?: string;
}

export interface BriefSection {
  title: string;
  items: BriefItem[];
}

export interface CheckFirst {
  /** The topic key the values share. */
  about: string;
  /** One dotted key on two current lines of one file: the only disagreement that needs no guessing. */
  kind: "same_key";
  why: string;
  /** Newest first, two or more. */
  items: BriefItem[];
}

export interface LeftOut {
  path: string;
  why: string;
  /** File lines that were left out, best first; absent when the whole file is meant. */
  lines?: number[];
}

/** A saved document or stored file that matches the task. Named, never quoted. */
export interface ToRead {
  kind: "document" | "file";
  title: string;
  description: string;
  /** For memory_read_document (with line, the passage that matched best) or memory_get_file. */
  path: string;
  line?: number;
}

export interface BriefRequest {
  task: string;
  maxTokens: number;
  also: string[];
  repo?: string;
  project?: string;
}

export interface BriefResult {
  /** The start of the task, at most 160 characters: the caller has the rest. */
  task: string;
  brief: string;
  /** Size of the default answer as JSON (see answerData), in characters / 4: what a client that shows structuredContent gives its model. */
  tokens: number;
  sections: BriefSection[];
  open_runs: Run[];
  lessons: BriefItem[];
  check_first: CheckFirst[];
  to_read: ToRead[];
  left_out: LeftOut[];
  /** What ran with less than usual, in plain English (no vector index answer, run store down). */
  notes: string[];
}
