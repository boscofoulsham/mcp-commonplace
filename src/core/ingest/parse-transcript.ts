// Plain transcripts (DESIGN 7.11): "Me:", "Them:" or "Name:" speaker labels, with optional timestamps
// before or after the label. Lenient by design, because Granola's "Copy transcript" layout is not documented.
// Runtime-agnostic: no Node or Workers imports.
import { MemoryError } from "../types.ts";
import type { NoteDoc, Side, TranscriptTurn } from "./types.ts";
import { baseName, cleanInline, dateFromFileName, headerDate, isDateLine, isNameList, matchDate, parseDateIn, parseField, readAttendees, sanitiseBody, slugify } from "./parse-text.ts";

const TIME = String.raw`(?:\[(\d{1,2}:\d{2}(?::\d{2})?)\]|\((\d{1,2}:\d{2}(?::\d{2})?)\)|(\d{1,2}:\d{2}(?::\d{2})?))`;
// "Me", "Them", or a name of up to five words: capitalised words, name particles, or a number ("Speaker 2")
// that is not the start of a time ("Hana Sato 00:01" is a name and a time).
const NAME_WORD = String.raw`\p{Lu}[\p{L}\p{M}'\u2019.\-]*`;
const LABEL = String.raw`(?:[Mm][Ee]|[Tt][Hh][Ee][Mm]|${NAME_WORD}(?:\s+(?:${NAME_WORD}|de|van|von|der|da|di|du|le|la|al|bin|\d{1,3}(?![:.]?\d))){0,4})`;
// [00:01:23] Me: text  |  Me [00:01:23]: text  |  Me: [00:01] text  |  14:02:05 - Them: text
const TURN = new RegExp(String.raw`^(?:${TIME}\s*[-\u2013]?\s*)?(${LABEL})(?:\s*${TIME})?\s*:\s*(?:${TIME}\s*[-\u2013]?\s*)?(.*)$`, "u");
// A label on its own line with a time ("Me 00:01", "[00:01] Them", "Fiona Marsh (00:12)"); the words follow.
const TURN_HEADER = new RegExp(String.raw`^(?:${TIME}\s*[-\u2013]?\s*(${LABEL})|(${LABEL})\s*${TIME})\s*:?$`, "u");
const OWNER_IS = /^me\s*(?:=|is)\s*(.+)$/i;

// Words that end in a colon in notes but are never speakers: header fields, note sections, release-note
// labels. A line starting with one is not a turn.
const NOT_SPEAKERS = new Set([
  "title", "date", "time", "owner", "note owner", "recorded by", "author", "attendees", "participants", "meeting",
  "subject", "location", "note", "notes", "summary", "action", "actions", "action items", "next steps", "todo",
  "update", "status", "context", "decision", "decision taken", "decided", "consequences", "new", "fixed", "improved",
  "changed", "added", "removed", "version", "released", "agenda", "topic", "http", "https", "re", "fyi", "ps",
]);

/** A label that is a field key or a date ("Thu 26 Nov" before a time) is not a speaker. */
function isSpeaker(label: string): boolean {
  return !NOT_SPEAKERS.has(label.toLowerCase()) && matchDate(label) === null;
}

const OWNER_KEYS = new Set(["owner", "note owner", "recorded by", "author"]);
const ATTENDEE_KEYS = new Set(["attendees", "participants"]);

export interface TurnStart {
  label: string;
  time?: string;
  /** Words on the same line; "" when the label stands on its own line. */
  text: string;
}

/** The speaker label, time and words when `line` starts a turn; null otherwise. */
export function matchTurn(line: string): TurnStart | null {
  const trimmed = line.trim();
  const m = TURN.exec(trimmed);
  if (m) {
    const label = m[4]!;
    if (!isSpeaker(label)) return null;
    const time = m[1] ?? m[2] ?? m[3] ?? m[5] ?? m[6] ?? m[7] ?? m[8] ?? m[9] ?? m[10];
    return { label, ...(time ? { time } : {}), text: m[11]! };
  }
  const h = TURN_HEADER.exec(trimmed);
  if (h) {
    const label = (h[4] ?? h[5])!;
    if (!isSpeaker(label)) return null;
    const time = (h[1] ?? h[2] ?? h[3] ?? h[6] ?? h[7] ?? h[8])!;
    return { label, time, text: "" };
  }
  return null;
}

/** True when two names are the same person: equal, or a first name alone against the full name. */
export function sameName(a: string, b: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const x = norm(a);
  const y = norm(b);
  if (x === y) return true;
  // A first name alone matches the full name either way round ("Hana" and "Hana Sato").
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return !short.includes(" ") && long.split(" ")[0] === short;
}

/** Side of a label: "Me" and the owner are "me", "Them" is "them"; other names are "them" only when the owner is known. */
export function sideOf(label: string, owner: string | undefined): Side {
  const l = label.toLowerCase();
  if (l === "me") return "me";
  if (l === "them") return "them";
  if (!owner) return "unknown";
  return sameName(label, owner) ? "me" : "them";
}

/**
 * The note with `owner` as its owner when it names none but one of its speakers or attendees is that
 * person by name ("Alex:" in a transcript whose memory belongs to Alex Example): turns whose side was
 * unknown are then decided against the owner, as a "Me = Alex" header would have done. Unchanged otherwise.
 */
export function withOwner(note: NoteDoc, owner: string): NoteDoc {
  if (note.owner) return note;
  const present = [...note.attendees, ...note.transcript.flatMap((t) => (t.speaker ? [t.speaker] : []))];
  const label = present.find((n) => sameName(n.replace(/\s*<[^>]*>\s*$/, ""), owner));
  if (!label) return note;
  return {
    ...note,
    owner,
    transcript: note.transcript.map((t) => (t.side === "unknown" && t.speaker ? { ...t, side: sideOf(t.speaker, owner) } : t)),
  };
}

/**
 * Turns from transcript lines. Lines before the first label are ignored (the caller reads them as a
 * header); lines after a turn with no label of their own continue it.
 */
export function parseTurns(lines: string[], owner: string | undefined): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  let current: TranscriptTurn | undefined;
  const finish = () => {
    if (current && current.text !== "") turns.push(current);
  };
  for (const raw of lines) {
    const line = cleanInline(raw);
    if (line === "") continue;
    const start = matchTurn(line);
    if (start) {
      finish();
      const isBare = /^(?:me|them)$/i.test(start.label);
      current = {
        side: sideOf(start.label, owner),
        ...(isBare ? {} : { speaker: start.label }),
        text: start.text.trim(),
        ...(start.time ? { time: start.time } : {}),
      };
    } else if (current) {
      current.text = current.text === "" ? line : `${current.text} ${line}`;
    }
  }
  finish();
  return turns;
}

/**
 * A date written in the title line ("Support catch-up, Mon 30 Nov 2026"). Only a date that can be read
 * in full counts: a title with no year (and none in the file name) or an impossible date is not an
 * error here, because the file name may still give the date.
 */
function dateInTitle(line: string, fileName: string): string | undefined {
  try {
    return parseDateIn(line, fileName) ?? undefined;
  } catch (e) {
    if (e instanceof MemoryError) return undefined;
    throw e;
  }
}

interface Header {
  title?: string;
  date?: string;
  owner?: string;
  /** An owner marked in the attendee list ("Alex Example (Me)"); an Owner field wins over it. */
  markedOwner?: string;
  attendees: string[];
}

const DATE_KEYS = new Set(["date", "meeting date", "call date", "when", "dated", "date and time"]);

/** A header line that opens with the date ("24/11/2026, Alex and Fiona"): its date, and the names after it. */
function readHeaderLine(line: string, header: Header, fileName: string): boolean {
  const found = headerDate(line, fileName);
  if (!found) return false;
  header.date = found.date;
  if (found.rest !== "" && isNameList(found.rest)) {
    const { names, owner } = readAttendees(found.rest);
    header.attendees.push(...names);
    header.markedOwner ??= owner;
  }
  return true;
}

/** Title, date, owner and attendees from the lines before the first turn. */
function readHeader(lines: string[], fileName: string): Header {
  const header: Header = { attendees: [] };
  for (const raw of lines) {
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(raw);
    const line = cleanInline(heading ? heading[1]! : raw);
    if (line === "") continue;
    const ownerIs = OWNER_IS.exec(line);
    if (ownerIs) {
      header.owner = ownerIs[1]!.trim();
      continue;
    }
    const field = parseField(line);
    if (field && OWNER_KEYS.has(field.key)) header.owner = field.value;
    else if (field && ATTENDEE_KEYS.has(field.key)) {
      const { names, owner } = readAttendees(field.value);
      header.attendees = names;
      header.markedOwner ??= owner;
    } else if (field && field.key === "title") header.title = field.value;
    else if (field && DATE_KEYS.has(field.key)) header.date = parseDateIn(field.value, fileName) ?? header.date;
    else if (header.date === undefined && isDateLine(line)) header.date = parseDateIn(line, fileName)!;
    else if (header.date === undefined && readHeaderLine(line, header, fileName)) continue;
    else if (header.title === undefined) {
      header.title = line;
      header.date ??= dateInTitle(line, fileName);
    }
  }
  return header;
}

/** A plain transcript file as a NoteDoc: no sections, every labelled turn in order. */
export function parseTranscriptNote(text: string, fileName: string): NoteDoc {
  const lines = sanitiseBody(text).split("\n");
  const first = lines.findIndex((l) => matchTurn(cleanInline(l)) !== null);
  const header = readHeader(first < 0 ? lines : lines.slice(0, first), fileName);
  header.owner ??= header.markedOwner;
  const transcript = parseTurns(first < 0 ? [] : lines.slice(first), header.owner);
  if (transcript.length === 0) {
    throw new MemoryError("INVALID_FORMAT", "The transcript has no speaker turns.", {
      hint: 'Start each turn with a speaker label such as "Me:", "Them:" or "Fiona Marsh:".',
    });
  }
  const date = header.date ?? dateFromFileName(fileName);
  if (!date) {
    throw new MemoryError("INVALID_FORMAT", "The transcript has no date.", {
      hint: 'Add a "Date: 2026-11-30" line above the first turn, or put the date in the file name.',
    });
  }
  const speakers = transcript.map((t) => t.speaker).filter((s): s is string => s !== undefined);
  return {
    format: "transcript",
    sourceId: `note/${slugify(baseName(fileName))}`,
    title: header.title ?? (baseName(fileName) || "Transcript"),
    date,
    ...(header.owner ? { owner: header.owner } : {}),
    attendees: header.attendees.length > 0 ? header.attendees : [...new Set(speakers)],
    sections: [],
    privateNotes: [],
    transcript,
  };
}
