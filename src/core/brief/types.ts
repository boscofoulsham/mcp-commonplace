// Shapes for memory_brief (docs/v3-contracts.md, C). Runtime-agnostic.
import type { Provenance, ToolContext } from "../types.ts";

export interface BriefItem {
  /** The whole fact: never cut. */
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
  planned?: { text: string; from: string; path: string; line: number; id: string }[];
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

/** One run as contract A defines it. Extra fields pass through. */
export interface BriefRun {
  id: string;
  title: string;
  repo?: string | null;
  chat_url?: string | null;
  agent?: string | null;
  parent_id?: string | null;
  status: string;
  started_at?: string | null;
  updated_at?: string | null;
  needs?: { question?: string | null; options?: unknown; url?: string | null } | null;
  result?: unknown;
}

/** The one thing the brief needs from the run store. Any object with this method will do. */
export interface OpenRunsProvider {
  list(query: { open_only: true; limit: number }): Promise<BriefRun[] | { runs: BriefRun[] }>;
}

/** The tool context as the brief reads it: `runs` is absent when no run store is configured. */
export interface BriefContext extends ToolContext {
  runs?: OpenRunsProvider;
}

export interface BriefRequest {
  task: string;
  maxTokens: number;
  also: string[];
  repo?: string;
  project?: string;
}

export interface BriefResult {
  task: string;
  brief: string;
  tokens: number;
  sections: BriefSection[];
  open_runs: BriefRun[];
  lessons: BriefItem[];
  check_first: CheckFirst[];
  left_out: LeftOut[];
  /** What ran with less than usual, in plain English (no vector index answer, run store down). */
  notes: string[];
}
