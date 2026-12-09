// Granola Public API note JSON (DESIGN 7.11): GET /v1/notes/{id}?include=transcript.
// The shape is checked with zod so a hostile or truncated file fails with a clear INVALID_FORMAT,
// never a crash. Runtime-agnostic: no Node or Workers imports.
import { z } from "zod";
import { MemoryError } from "../types.ts";
import { isIsoDate } from "../temporal.ts";
import type { NoteDoc, NoteSection, Side, TranscriptTurn } from "./types.ts";
import { cleanInline, parseMarkdown, sanitiseBody } from "./parse-text.ts";

const Person = z.object({ name: z.string().nullish(), email: z.string().nullish() });

const Segment = z.object({
  speaker: z
    .object({ source: z.string().nullish(), attribution: z.string().nullish(), name: z.string().nullish() })
    .nullish(),
  text: z.string(),
  start_time: z.string().nullish(),
});

const GranolaNote = z.object({
  id: z.string(),
  title: z.string().nullish(),
  owner: Person.nullish(),
  created_at: z.string(),
  calendar_event: z.object({ event_title: z.string().nullish() }).nullish(),
  attendees: z.array(Person).nullish(),
  summary_text: z.string().nullish(),
  summary_markdown: z.string().nullish(),
  private_notes_text: z.string().nullish(),
  private_notes_markdown: z.string().nullish(),
  transcript: z.array(Segment).nullish(),
});
type GranolaNote = z.infer<typeof GranolaNote>;

// Granola ids are "not_" plus 14 letters and digits; anything else is refused before it reaches src metadata.
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** True when parsed JSON looks like a Granola note or the API's list wrapper, so detection can claim it. */
export function looksLikeGranola(json: unknown): boolean {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return false;
  const o = json as Record<string, unknown>;
  if (Array.isArray(o.notes)) return true;
  if (o.object === "note") return true;
  return typeof o.id === "string" && ["summary_markdown", "summary_text", "transcript"].some((k) => k in o);
}

/** The single note in a parsed file: the note itself, or the only entry of a `{ "notes": [...] }` list. */
function singleNote(json: unknown): unknown {
  const o = json as Record<string, unknown>;
  if (!Array.isArray(o.notes)) return json;
  if (o.notes.length !== 1) {
    throw new MemoryError("INVALID_FORMAT", `The file holds a list of ${o.notes.length} notes; ingest reads one note per file.`, {
      hint: "Export each note on its own with GET /v1/notes/{id}?include=transcript and ingest the files one at a time.",
    });
  }
  return o.notes[0];
}

/**
 * Source id in the `src:` grammar of format.ts, which allows only lower-case letters, digits and ". / : -",
 * so "not_Bt8Nc3Vy6HdQ1j" becomes "granola/not-bt8nc3vy6hdq1j" (Granola's own web links use lower case too).
 */
export function granolaSourceId(id: string): string {
  return `granola/${id.toLowerCase().replace(/_/g, "-")}`;
}

function sideOf(speaker: { source?: string | null; attribution?: string | null } | null | undefined): Side {
  if (speaker?.attribution === "me" || speaker?.attribution === "them") return speaker.attribution;
  if (speaker?.source === "microphone") return "me";
  if (speaker?.source === "speaker") return "them";
  return "unknown";
}

function turns(note: GranolaNote): TranscriptTurn[] {
  const out: TranscriptTurn[] = [];
  for (const seg of note.transcript ?? []) {
    const text = cleanInline(seg.text);
    if (text === "") continue;
    const name = cleanInline(seg.speaker?.name ?? "");
    out.push({
      side: sideOf(seg.speaker),
      ...(name ? { speaker: name } : {}),
      text,
      ...(seg.start_time ? { time: seg.start_time } : {}),
    });
  }
  return out;
}

/** Sections from markdown headings and bullets, dropping headings with nothing under them. */
function markdownSections(markdown: string): NoteSection[] {
  return parseMarkdown(markdown, { takeTitle: false })
    .blocks.filter((b) => b.items.length > 0)
    .map((b) => ({ heading: b.heading, items: b.items.map((i) => i.text) }));
}

/** Plain-text fallback: one item per paragraph (blank-line separated) under heading "". */
function paragraphSection(text: string): NoteSection[] {
  const items = sanitiseBody(text)
    .split(/\n\s*\n/)
    .map(cleanInline)
    .filter((p) => p !== "");
  return items.length > 0 ? [{ heading: "", items }] : [];
}

/** Private notes are typed line by line, so each line is its own item even without bullets. */
function privateSections(note: GranolaNote): NoteSection[] {
  const md = note.private_notes_markdown ?? note.private_notes_text;
  if (!md) return [];
  return parseMarkdown(md, { takeTitle: false, joinLines: false })
    .blocks.filter((b) => b.items.length > 0)
    .map((b) => ({ heading: b.heading, items: b.items.map((i) => i.text) }));
}

/** "Fiona Marsh <fiona@wellway.example>", or the bare address when there is no name. */
function withAddress(name: string | null | undefined, email: string): string {
  const n = cleanInline(name ?? "");
  const e = cleanInline(email);
  return n ? `${n} <${e}>` : e;
}

/** A Granola API note (already JSON-parsed) as a NoteDoc. */
export function parseGranolaNote(json: unknown): NoteDoc {
  const parsed = GranolaNote.safeParse(singleNote(json));
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const where = issue.path.length > 0 ? issue.path.join(".") : "the note";
    throw new MemoryError("INVALID_FORMAT", `This is not a readable Granola note: ${where}: ${issue.message}.`, {
      hint: "Use the JSON returned by Granola's GET /v1/notes/{id}?include=transcript, unchanged.",
    });
  }
  const note = parsed.data;
  if (!ID_RE.test(note.id)) {
    throw new MemoryError("INVALID_FORMAT", "The Granola note id has unexpected characters.", {
      hint: 'Granola note ids look like "not_" followed by 14 letters and digits.',
    });
  }
  const date = note.created_at.slice(0, 10);
  if (!isIsoDate(date)) {
    throw new MemoryError("INVALID_FORMAT", `The Granola note's created_at "${note.created_at.slice(0, 40)}" is not an ISO date.`, {
      hint: "created_at should look like 2026-11-27T10:30:00Z.",
    });
  }
  const sections = note.summary_markdown ? markdownSections(note.summary_markdown) : paragraphSection(note.summary_text ?? "");
  const transcript = turns(note);
  const privateNotes = privateSections(note);
  if (sections.length === 0 && transcript.length === 0 && privateNotes.length === 0) {
    throw new MemoryError("INVALID_FORMAT", "The Granola note has no summary, private notes or transcript.", {
      hint: "List results carry no content. Fetch the full note with GET /v1/notes/{id}?include=transcript.",
    });
  }
  const owner = cleanInline(note.owner?.name ?? note.owner?.email ?? "");
  const attendees = (note.attendees ?? []).map((a) => cleanInline(a.name ?? a.email ?? "")).filter((a) => a !== "");
  const people = [note.owner, ...(note.attendees ?? [])].flatMap((p) => (p?.email ? [withAddress(p.name, p.email)] : []));
  return {
    format: "granola-api",
    sourceId: granolaSourceId(note.id),
    title: cleanInline(note.title ?? note.calendar_event?.event_title ?? "") || "Untitled Granola note",
    date,
    ...(owner ? { owner } : {}),
    attendees: [...new Set(attendees)],
    ...(people.length > 0 ? { people } : {}),
    sections,
    privateNotes,
    transcript,
  };
}
