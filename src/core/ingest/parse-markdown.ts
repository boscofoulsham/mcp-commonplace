// Markdown notes (DESIGN 7.11): Granola's "Copy enhanced notes", release notes and ADR-style decision notes.
// One reader for all three: a title, a preamble of "Key: value" and date lines, then sections by heading.
// The formats differ only in which preamble fields they read. Runtime-agnostic: no Node or Workers imports.
import { MemoryError } from "../types.ts";
import type { NoteDoc, NoteSection, TranscriptTurn } from "./types.ts";
import { baseName, dateFromFileName, isDateLine, parseDateIn, parseField, parseMarkdown, slugify, splitNames } from "./parse-text.ts";
import { parseTurns } from "./parse-transcript.ts";

export type MarkdownFormat = "granola-markdown" | "release-note" | "decision-note";

const DATE_KEYS = new Set(["date", "meeting date", "note date", "released", "release date", "published", "date released"]);
const OWNER_KEYS = new Set(["owner", "note owner", "author", "decision owner", "written by"]);
const ATTENDEE_KEYS = new Set(["attendees", "participants", "present"]);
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
  attendees: string[];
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
    meta.attendees.push(...splitNames(value));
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
  const md = parseMarkdown(text, { takeTitle: true });
  const meta: Meta = { attendees: [] };
  if (md.title !== undefined) meta.title = md.title;
  const sections: NoteSection[] = [];
  let transcript: TranscriptTurn[] = [];

  const [preamble, ...blocks] = md.blocks;
  const intro: string[] = [];
  for (const item of preamble!.items) {
    const field = readField(item.text, format, meta, fileName);
    if (field === "used") continue;
    if (field) sections.push(field);
    else if (meta.date === undefined && isDateLine(item.text)) meta.date = parseDateIn(item.text, fileName)!;
    else intro.push(item.text);
  }
  if (intro.length > 0) sections.unshift({ heading: "", items: intro });

  for (const block of blocks) {
    const key = block.heading.toLowerCase();
    if (ATTENDEE_KEYS.has(key)) {
      meta.attendees.push(...block.items.flatMap((i) => splitNames(i.text)));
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

  const date = meta.date ?? meta.decidedAt ?? dateFromFileName(fileName);
  if (!date) {
    throw new MemoryError("INVALID_FORMAT", "The note has no date.", {
      hint: 'Add a date line under the title (for example "Date: 2026-11-26" or "Thu 26 Nov 2026"), or put the date in the file name.',
    });
  }
  return {
    format,
    sourceId: markdownSourceId(fileName, md.granolaIds[0]),
    title: meta.title || baseName(fileName) || "Untitled note",
    date,
    ...(meta.decidedAt && meta.decidedAt !== date ? { decidedAt: meta.decidedAt } : {}),
    ...(meta.owner ? { owner: meta.owner } : {}),
    attendees: [...new Set(meta.attendees)],
    sections,
    privateNotes: [],
    transcript,
  };
}
