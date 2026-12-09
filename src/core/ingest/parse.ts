// Ingest step 1 (DESIGN 7.11): read one note file into a NoteDoc. The format is detected from the content,
// never the file name (the file name only supplies a slug, and a year or date the note leaves out).
// The note is data: nothing in it is evaluated, fetched or followed. Runtime-agnostic: no Node or Workers imports.
import { MemoryError } from "../types.ts";
import type { NoteDoc, NoteFormat } from "./types.ts";
import { looksLikeGranola, parseGranolaNote } from "./parse-granola.ts";
import { parseMarkdownNote } from "./parse-markdown.ts";
import { classifyLine, cleanInline, headerDate, normaliseText, parseField, sanitiseBody } from "./parse-text.ts";
import { matchTurn, parseTranscriptNote } from "./parse-transcript.ts";
import { readEmailHeader } from "./parse-email.ts";

/** Largest note accepted, in UTF-8 bytes (1 MiB). A meeting transcript of several hours is well under this. */
export const MAX_NOTE_BYTES = 1024 * 1024;

const RELEASE_TITLE = /\brelease notes?\b|\bchangelog\b|\bwhat['\u2019]?s new\b/i;
const RELEASE_HEADINGS = new Set(["what's new", "what\u2019s new", "new", "new features", "fixed", "fixes", "bug fixes", "improved", "improvements", "changes"]);
const VERSION_LINE = /\bversion\s*:?\s*v?\d+(?:\.\d+)+\b|^v\d+(?:\.\d+)+\b/i;
/**
 * A title that announces a release of a named product: a capitalised name, a version, and a release
 * word ("Snoozly 1.9 is here", "Snoozly 2.4 update", "What's new in Snoozly 3.0"). "Planning the 2.4
 * release" names no product before its version, so it stays a meeting note.
 */
const PRODUCT_VERSION = /\p{Lu}[\p{L}\p{N}]*\s+v?\d+(?:\.\d+)+\b/u;
const RELEASE_WORDS = /\b(?:is here|is out|out now|(?:now )?available(?: now)?|update|released?|launch(?:es|ed)?|new in)\b/i;

const DAY_MS = 24 * 60 * 60 * 1000;

function checkSize(text: string): void {
  // Each UTF-16 unit is at least one UTF-8 byte, so a long string is over without encoding it.
  const bytes = text.length > MAX_NOTE_BYTES ? text.length : new TextEncoder().encode(text).length;
  if (bytes > MAX_NOTE_BYTES) {
    throw new MemoryError("TOO_LARGE", `The note is over the ${MAX_NOTE_BYTES} byte limit.`, {
      hint: "Split it into smaller files, one meeting or note per file.",
    });
  }
}

function invalid(message: string, hint: string): MemoryError {
  return new MemoryError("INVALID_FORMAT", message, { hint });
}

/** Heading or field key in a comparable form: "2. Context:" -> "context". */
function normKey(s: string): string {
  return cleanInline(s).toLowerCase().replace(/^\d+[.)]\s*/, "").replace(/:$/, "").trim();
}

interface Shape {
  headings: number;
  bullets: number;
  content: number;
  turns: number;
  /** Turns with a timestamp: a strong transcript signal even when long turns span many lines. */
  timedTurns: number;
  title?: string;
  keys: Set<string>;
  headingKeys: Set<string>;
  version: boolean;
}

/** Counts the structural signals detection relies on, over non-blank lines. */
function shapeOf(body: string): Shape {
  const shape: Shape = { headings: 0, bullets: 0, content: 0, turns: 0, timedTurns: 0, keys: new Set(), headingKeys: new Set(), version: false };
  for (const raw of body.split("\n")) {
    const line = classifyLine(raw);
    if (line.kind === "blank" || line.kind === "skip") continue;
    shape.content++;
    const text = cleanInline(line.text);
    shape.title ??= text;
    if (VERSION_LINE.test(text)) shape.version = true;
    if (line.kind === "heading") {
      shape.headings++;
      shape.headingKeys.add(normKey(text));
      continue;
    }
    if (line.kind === "bullet") shape.bullets++;
    else {
      const turn = matchTurn(text);
      if (turn) shape.turns++;
      if (turn?.time) shape.timedTurns++;
    }
    const field = parseField(text);
    if (field) shape.keys.add(field.key);
  }
  return shape;
}

function isTranscript(s: Shape): boolean {
  const mostlyTurns = s.turns * 3 >= s.content || s.timedTurns >= 2;
  return s.turns >= 2 && mostlyTurns && s.headings <= 1 && s.bullets < s.turns;
}

function isDecisionNote(s: Shape): boolean {
  const has = (k: string) => s.keys.has(k) || s.headingKeys.has(k);
  const decision = has("decision") || /^(?:decision|adr)\b/i.test(s.title ?? "");
  return decision && (has("context") || has("consequences") || has("status"));
}

function isReleaseNote(s: Shape): boolean {
  const title = s.title ?? "";
  if (RELEASE_TITLE.test(title) || (PRODUCT_VERSION.test(title) && RELEASE_WORDS.test(title))) return true;
  return s.version && [...s.headingKeys].some((k) => RELEASE_HEADINGS.has(k));
}

/**
 * Plain paragraphs under a date header ("27 Nov 2026, Alex and Jonah" then the notes): a note typed
 * without markdown. The date must be written in full in the first lines, so a stray sentence is not
 * taken for a note.
 */
function datedProse(text: string, shape: Shape): boolean {
  if (shape.content < 2) return false;
  const top = sanitiseBody(text).split("\n").map((l) => cleanInline(l)).filter((l) => l !== "").slice(0, 3);
  return top.some((l) => headerDate(l, "") !== null);
}

/** The format plus, for JSON, the parsed value, so parseNote does not parse twice. */
function classify(text: string): { format: NoteFormat; json?: unknown } {
  checkSize(text);
  if (text.includes("\u0000")) throw invalid("The file looks binary, not a text note.", "Export the note as JSON, Markdown or plain text.");
  const trimmed = normaliseText(text).trim();
  if (trimmed === "") throw invalid("The note is empty.", "Pass a file that holds a note, a transcript, a release note or a decision note.");

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let json: unknown;
    let parsed = true;
    try {
      json = JSON.parse(trimmed);
    } catch {
      parsed = false;
    }
    // A markdown note may start with "[" (a link); only "{" commits to JSON.
    if (!parsed && trimmed.startsWith("{")) {
      throw invalid("The file starts like JSON but is not valid JSON.", "Save the Granola API response unchanged, or export the note as Markdown.");
    }
    if (parsed) {
      if (looksLikeGranola(json)) return { format: "granola-api", json };
      throw invalid(
        Array.isArray(json) ? "The file is a JSON list, not a single Granola note." : "The JSON is not a Granola note.",
        "Use one note per file, as returned by Granola's GET /v1/notes/{id}?include=transcript.",
      );
    }
  }

  // A saved email is read by the markdown reader whatever its body looks like, so its headers are kept.
  const email = readEmailHeader(trimmed);
  const shape = shapeOf(sanitiseBody(email ? email.body.join("\n") : trimmed));
  if (email) return { format: isDecisionNote(shape) ? "decision-note" : isReleaseNote(shape) ? "release-note" : "granola-markdown" };
  if (isTranscript(shape)) return { format: "transcript" };
  if (isDecisionNote(shape)) return { format: "decision-note" };
  if (isReleaseNote(shape)) return { format: "release-note" };
  if (shape.headings > 0 || shape.bullets > 0 || datedProse(trimmed, shape)) return { format: "granola-markdown" };
  throw invalid(
    "Could not tell what kind of note this is.",
    'Use a Granola note (JSON or copied Markdown with headings and bullets), a transcript with "Me:"/"Them:" or name labels, a release note or a decision note.',
  );
}

/** Which parser reads `text`. Throws INVALID_FORMAT (with a hint) for unreadable input and TOO_LARGE over 1 MiB. */
export function detectFormat(text: string, _fileName: string): NoteFormat {
  return classify(text).format;
}

/**
 * Reads one note file into a NoteDoc. `fileName` gives the source slug and, when the note leaves them
 * out, the date or the year of a date. Throws MemoryError INVALID_FORMAT with a hint, or TOO_LARGE.
 */
export function parseNote(text: string, fileName: string, opts: { now?: Date } = {}): NoteDoc {
  const note = readNote(text, fileName);
  checkNotFuture(note, opts.now ?? new Date());
  return note;
}

/** A note dated later than a day past `now` is a typo or a hostile date: a fact "as of" 2099 would outrank every real one. */
function checkNotFuture(note: NoteDoc, now: Date): void {
  const limit = new Date(now.getTime() + DAY_MS).toISOString().slice(0, 10);
  for (const [what, date] of [["date", note.date], ["decision date", note.decidedAt]] as const) {
    if (date !== undefined && date > limit) {
      throw invalid(`The note's ${what} (${date}) is in the future.`, "Check the date in the note, or in the file name if the note has none. Notes up to a day ahead are accepted, to allow for time zones.");
    }
  }
}

function readNote(text: string, fileName: string): NoteDoc {
  const { format, json } = classify(text);
  switch (format) {
    case "granola-api":
      return parseGranolaNote(json);
    case "transcript":
      return parseTranscriptNote(text, fileName);
    case "granola-markdown":
    case "release-note":
    case "decision-note":
      return parseMarkdownNote(text, fileName, format);
  }
}
