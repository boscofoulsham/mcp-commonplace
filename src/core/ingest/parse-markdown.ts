// Markdown notes (DESIGN 7.11): Granola's "Copy enhanced notes", release notes, ADR-style decision notes
// and notes saved from a mail client (From/To/Date/Subject headers above the body). One reader for all:
// a title, a preamble of "Key: value" and date lines, then sections by heading. The formats differ only
// in which preamble fields they read. Runtime-agnostic: no Node or Workers imports.
import { MemoryError } from "../types.ts";
import type { NoteDoc, NoteSection, TranscriptTurn } from "./types.ts";
import { cleanSubject, readEmailHeader, splitAddresses, type EmailHeader } from "./parse-email.ts";
import {
  baseName,
  dateFromFileName,
  headerDate,
  isDateLine,
  isNameList,
  parseDateIn,
  parseField,
  parseMarkdown,
  readAttendees,
  slugify,
  type MdBlock,
} from "./parse-text.ts";
import { parseTurns } from "./parse-transcript.ts";

export type MarkdownFormat = "granola-markdown" | "release-note" | "decision-note";

const DATE_KEYS = new Set([
  "date", "meeting date", "note date", "call date", "date and time", "when", "dated", "sent",
  "released", "release date", "published", "date released",
]);
const OWNER_KEYS = new Set(["owner", "note owner", "author", "decision owner", "written by"]);
const ATTENDEE_KEYS = new Set(["attendees", "participants", "present", "invitees", "with", "decided by", "deciders"]);
/**
 * Lines from the top of the note in which a header line that opens with a date ("27 Nov 2026, Alex
 * Example and Jonah Pike") is looked for: a date further down is about the content, not the note.
 */
const HEADER_LINES = 3;
const DECIDED_KEYS = new Set(["decided", "decided on", "decision taken", "decision date", "date decided", "decision made"]);
// ADR parts that a decision note may write as one-line fields ("Context: ...") instead of headings.
const DECISION_PARTS = new Map([
  ["context", "Context"],
  ["decision", "Decision"],
  ["consequences", "Consequences"],
  ["status", "Status"],
]);

interface Meta {
  title?: string;
  date?: string;
  decidedAt?: string;
  owner?: string;
  /** An owner marked in an attendee list ("Alex Example (Me)"); an explicit Owner field wins over it. */
  markedOwner?: string;
  author?: string;
  attendees: string[];
}

function addAttendees(meta: Meta, value: string): void {
  const { names, owner } = readAttendees(value);
  meta.attendees.push(...names);
  meta.markedOwner ??= owner;
}

/**
 * A header line near the top that opens with the note's date: its date becomes the note's, and what
 * follows it is read as the attendees when it is a list of names. False when the line is not one.
 */
function readHeaderLine(text: string, meta: Meta, fileName: string): boolean {
  const header = headerDate(text, fileName);
  if (!header) return false;
  meta.date = header.date;
  if (header.rest !== "" && isNameList(header.rest)) addAttendees(meta, header.rest);
  return true;
}

/** Title, date, sender and everyone addressed, from an email's headers. */
function readEmailMeta(email: EmailHeader, meta: Meta, fileName: string): void {
  const subject = email.fields.get("subject");
  if (subject) meta.title = cleanSubject(subject);
  const when = email.fields.get("date") ?? email.fields.get("sent");
  if (when) meta.date = parseDateIn(when, fileName) ?? undefined;
  const from = email.fields.get("from");
  if (from) meta.author = splitAddresses(from)[0];
  // Addresses are kept with the names, so the note's sides can be told apart by domain.
  for (const key of ["from", "to", "cc"]) meta.attendees.push(...splitAddresses(email.fields.get(key) ?? ""));
}

/**
 * A header line at the top of the first section ("## Notes" then "27 Nov 2026, Alex and Jonah"), read
 * and removed when the preamble gave no date.
 */
function takeFirstSectionHeader(blocks: MdBlock[], meta: Meta, fileName: string): void {
  const first = blocks[0]?.items[0];
  if (meta.date === undefined && first && readHeaderLine(first.text, meta, fileName)) blocks[0]!.items.shift();
}

/**
 * The note's date when no field or header line gave one: a date in the title ("Weekly finance
 * check-in, 27 Nov 2026"), else a full date in the file name. Undefined when there is none anywhere.
 */
function fallbackDate(title: string | undefined, fileName: string): string | undefined {
  return (title !== undefined ? headerDateAnywhere(title, fileName) : undefined) ?? dateFromFileName(fileName);
}

/** A readable full date anywhere in a title, or undefined (a title with a year-less date is not an error). */
function headerDateAnywhere(title: string, fileName: string): string | undefined {
  try {
    return parseDateIn(title, fileName) ?? undefined;
  } catch (e) {
    if (e instanceof MemoryError) return undefined;
    throw e;
  }
}

/**
 * Reads a "Key: value" item into `meta` when it is a field this format knows. Returns "used" when the
 * item was metadata, a section when a decision note wrote an ADR part as a field, or null for content.
 */
function readField(text: string, format: MarkdownFormat, meta: Meta, fileName: string): "used" | NoteSection | null {
  const field = parseField(text);
  if (!field) return null;
  const { key, value } = field;
  if (key === "title") {
    if (format === "decision-note" || meta.title === undefined) meta.title = value;
    return "used";
  }
  if (DATE_KEYS.has(key)) {
    meta.date ??= parseDateIn(value, fileName) ?? undefined;
    return "used";
  }
  if (OWNER_KEYS.has(key)) {
    meta.owner = value;
    return "used";
  }
  if (ATTENDEE_KEYS.has(key)) {
    addAttendees(meta, value);
    return "used";
  }
  if (format !== "decision-note") return null;
  if (DECIDED_KEYS.has(key)) {
    meta.decidedAt ??= parseDateIn(value, fileName) ?? undefined;
    return "used";
  }
  const part = DECISION_PARTS.get(key);
  return part ? { heading: part, items: [value] } : null;
}

/** "note/<slug of the file name>", with a clearly-identified Granola note id appended when the note links one. */
function markdownSourceId(fileName: string, granolaId: string | undefined): string {
  if (!granolaId) return `note/${slugify(baseName(fileName))}`;
  return `note/${slugify(baseName(fileName), 99 - granolaId.length)}-${granolaId}`;
}

/** A markdown note of the given format as a NoteDoc. */
export function parseMarkdownNote(text: string, fileName: string, format: MarkdownFormat): NoteDoc {
  const email = readEmailHeader(text);
  const md = parseMarkdown(email ? email.body.join("\n") : text, { takeTitle: email === null });
  const meta: Meta = { attendees: [] };
  if (email) readEmailMeta(email, meta, fileName);
  else if (md.title !== undefined) meta.title = md.title;
  const sections: NoteSection[] = [];
  let transcript: TranscriptTurn[] = [];

  const [preamble, ...blocks] = md.blocks;
  const intro: string[] = [];
  // Lines other than fields seen so far: a header line is looked for among the first few of them.
  let plain = 0;
  for (const item of preamble!.items) {
    const field = readField(item.text, format, meta, fileName);
    if (field === "used") continue;
    if (field) sections.push(field);
    // A date-only line anywhere in the preamble is the note's date; a year-less one with no year in the
    // file name fails here with a hint, because the note plainly meant it as its date.
    else if (meta.date === undefined && isDateLine(item.text)) meta.date = parseDateIn(item.text, fileName)!;
    else if (meta.date === undefined && plain++ < HEADER_LINES && readHeaderLine(item.text, meta, fileName)) continue;
    else intro.push(item.text);
  }
  if (intro.length > 0) sections.unshift({ heading: "", items: intro });
  takeFirstSectionHeader(blocks, meta, fileName);

  for (const block of blocks) {
    const key = block.heading.toLowerCase();
    if (ATTENDEE_KEYS.has(key)) {
      for (const item of block.items) addAttendees(meta, item.text);
      continue;
    }
    // ADRs often give one-line metadata its own heading ("## Date" then "2026-11-20").
    const metaHeading = key === "title" || DATE_KEYS.has(key) || OWNER_KEYS.has(key) || (format === "decision-note" && DECIDED_KEYS.has(key));
    if (metaHeading && block.items.length > 0) {
      readField(`${block.heading}: ${block.items[0]!.text}`, format, meta, fileName);
      continue;
    }
    if (key === "transcript") {
      transcript = [...transcript, ...parseTurns(block.items.map((i) => i.text), meta.owner)];
      continue;
    }
    const items: string[] = [];
    for (const item of block.items) {
      // Only decision notes read fields inside sections ("Decision taken: 12 November 2026" under "Decision").
      if (format === "decision-note" && DECIDED_KEYS.has(parseField(item.text)?.key ?? "")) {
        readField(item.text, format, meta, fileName);
        continue;
      }
      items.push(item.text);
    }
    if (items.length > 0) sections.push({ heading: block.heading, items });
  }

  const date = meta.date ?? meta.decidedAt ?? fallbackDate(meta.title, fileName);
  if (!date) {
    throw new MemoryError("INVALID_FORMAT", "The note has no date.", {
      hint: 'Add a date line under the title (for example "Date: 2026-11-26" or "Thu 26 Nov 2026"), or put the date in the file name.',
    });
  }
  const owner = meta.owner ?? meta.markedOwner;
  return {
    format,
    sourceId: markdownSourceId(fileName, md.granolaIds[0]),
    title: meta.title || baseName(fileName) || "Untitled note",
    date,
    ...(meta.decidedAt && meta.decidedAt !== date ? { decidedAt: meta.decidedAt } : {}),
    ...(owner ? { owner } : {}),
    ...(meta.author ? { author: meta.author } : {}),
    attendees: [...new Set(meta.attendees)],
    sections,
    privateNotes: [],
    transcript,
  };
}
