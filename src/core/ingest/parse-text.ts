// Text helpers shared by the ingest parsers (DESIGN 7.11): sanitising, inline markdown removal,
// dates, slugs and markdown line structure. Runtime-agnostic: no Node or Workers imports.
// Everything here treats the note as data: nothing is evaluated, fetched or followed.
import { MemoryError } from "../types.ts";
import { isIsoDate } from "../temporal.ts";

// ---------------------------------------------------------------------------
// Sanitising
// ---------------------------------------------------------------------------

// Zero-width, bidirectional and Unicode tag characters (the same set the privacy filter flags),
// plus the soft hyphen and Mongolian vowel separator, which also render as nothing.
const INVISIBLE = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
// C0 and C1 controls other than tab and newline. Built from a string so the source holds no raw controls.
// eslint-disable-next-line no-control-regex
const CONTROL = new RegExp("[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f]", "g");
// A comment is stripped within its line only: an unclosed "<!--" ends at the end of its line, so one stray
// opener cannot swallow the bullets below it (they stay in the note, where the report can list them).
// The scan never crosses a newline and never backtracks, so it is linear.
const HTML_COMMENT = /<!--[^\n]*?(?:-->|$)/gm;

/**
 * Line endings to "\n", Unicode line separators to newlines, tabs to spaces, and invisible and
 * control characters removed. Safe on raw JSON text: it changes nothing a valid JSON string may hold raw.
 */
export function normaliseText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u2028\u2029]/g, "\n")
    .replace(/\t/g, "    ")
    .replace(INVISIBLE, "")
    .replace(CONTROL, "");
}

/** normaliseText plus HTML comments removed: for markdown and plain-text bodies, never raw JSON. */
export function sanitiseBody(text: string): string {
  return normaliseText(text).replace(HTML_COMMENT, "");
}

// Every pattern below is written to run in linear time on a 1 MiB line: link text cannot hold "[", and
// emphasis cannot hold its own delimiter, so a run of unclosed openers fails fast instead of rescanning.
// [text](url "title") and ![alt](url): one level of parentheses inside the URL is allowed.
const INLINE_LINK = /!?\[([^[\]\n]*)\]\(\s*<?(?:[^()\s<>]|\([^()\s]*\))*>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
const REF_LINK = /!?\[([^[\]\n]+)\]\[[^[\]\n]*\]/g;
const AUTOLINK = /<((?:https?|mailto):[^>\s]+)>/gi;
const STRONG_STAR = /(?<!\\)\*\*(?=\S)((?:(?!\*\*)[^\n])*?\S)\*\*/g;
const STRONG_UNDERSCORE = /(?<![\\\w])__(?=\S)((?:(?!__)[^\n])*?\S)__(?!\w)/g;
const EM_STAR = /(?<![\\\w*])\*(?=[^\s*])([^*\n]*?[^\s*\\])?\*(?![\w*])/g;
const EM_UNDERSCORE = /(?<![\\\w])_(?=[^\s_])([^_\n]*?[^\s_\\])?_(?!\w)/g;
const STRIKE = /(?<!\\)~~(?=\S)((?:(?!~~)[^\n])*?\S)~~/g;
// Single or double backticks around text with no backtick in it.
const CODE = /(?<![\\`])(`{1,2})(?!`)([^`\n]+)\1(?!`)/g;
const ESCAPE = /\\([\\`*_{}[\]()#+\-.!~|<>])/g;

/**
 * One line of note text as plain words: invisible characters and HTML comments removed, link syntax
 * replaced by its text (an image by its alt text), emphasis, strike-through and code markers dropped,
 * markdown escapes undone and whitespace collapsed.
 */
export function cleanInline(s: string): string {
  let t = sanitiseBody(s);
  // Links can nest (an image inside a link), so repeat until nothing changes; three rounds cover it.
  for (let i = 0; i < 3; i++) {
    const next = t.replace(INLINE_LINK, "$1").replace(REF_LINK, "$1");
    if (next === t) break;
    t = next;
  }
  t = t.replace(AUTOLINK, "$1");
  t = t.replace(CODE, (_m, _ticks: string, code: string) => code.trim());
  for (let i = 0; i < 3; i++) {
    const next = t
      .replace(STRONG_STAR, "$1")
      .replace(STRONG_UNDERSCORE, "$1")
      .replace(EM_STAR, (_m, inner?: string) => inner ?? "")
      .replace(EM_UNDERSCORE, (_m, inner?: string) => inner ?? "")
      .replace(STRIKE, "$1");
    if (next === t) break;
    t = next;
  }
  return t.replace(ESCAPE, "$1").replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// File names and slugs
// ---------------------------------------------------------------------------

/** The file name without folders or a known note extension. */
export function baseName(fileName: string): string {
  const last = fileName.split(/[\\/]/).pop() ?? "";
  return last.replace(/\.(?:md|markdown|txt|text|json)$/i, "");
}

/**
 * Lower-case ASCII slug that fits the `src:` metadata grammar in format.ts
 * ([a-z0-9][a-z0-9._/:-]*, at most 120 characters including the "note/" prefix).
 */
export function slugify(s: string, max = 100): string {
  const slug = s
    .normalize("NFKD")
    .replace(/[\u0300-\u036F]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, max)
    .replace(/[-.]+$/, "");
  return slug || "note";
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const ISO_DATE = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/;
const DAY_MONTH = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}(?:,?\\s+(\\d{4}))?(?![\\w])`, "i");
const MONTH_DAY = new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?![\\d:])(?:,?\\s+(\\d{4}))?(?![\\w:])`, "i");
// Day first, as written in the UK; a US-style note with the day under 13 would be misread, so the
// hint on a bad date says which order is expected.
const SLASH_DATE = /(?<![\d/])(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\d/])/;
// Day first with dots, as many European calendars write it ("24.11.2026"); four-digit year only, so a
// version number ("2.3.1") is never a date.
const DOT_DATE = /(?<![\d.])(\d{1,2})\.(\d{1,2})\.(\d{4})(?!\d|\.\d)/;
// Year first with slashes ("2026/11/24"), as some exports write it.
const YMD_SLASH = /(?<![\d/])(\d{4})\/(\d{1,2})\/(\d{1,2})(?![\d/])/;

export interface DateMatch {
  day: number;
  month: number;
  year?: number;
  index: number;
  length: number;
}

/** The earliest date written in `s` in any supported form, or null. Year is absent when not written. */
export function matchDate(s: string): DateMatch | null {
  const found: DateMatch[] = [];
  const iso = ISO_DATE.exec(s);
  if (iso) found.push({ year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]), index: iso.index, length: iso[0].length });
  const dm = DAY_MONTH.exec(s);
  if (dm) found.push({ day: Number(dm[1]), month: monthNumber(dm[2]!), year: optionalNumber(dm[3]), index: dm.index, length: dm[0].length });
  const md = MONTH_DAY.exec(s);
  if (md) found.push({ month: monthNumber(md[1]!), day: Number(md[2]), year: optionalNumber(md[3]), index: md.index, length: md[0].length });
  const sl = SLASH_DATE.exec(s);
  if (sl) found.push({ day: Number(sl[1]), month: Number(sl[2]), year: Number(sl[3]), index: sl.index, length: sl[0].length });
  const dot = DOT_DATE.exec(s);
  if (dot) found.push({ day: Number(dot[1]), month: Number(dot[2]), year: Number(dot[3]), index: dot.index, length: dot[0].length });
  const ymd = YMD_SLASH.exec(s);
  if (ymd) found.push({ year: Number(ymd[1]), month: Number(ymd[2]), day: Number(ymd[3]), index: ymd.index, length: ymd[0].length });
  found.sort((a, b) => a.index - b.index);
  return found[0] ?? null;
}

function monthNumber(name: string): number {
  return MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
}

function optionalNumber(s: string | undefined): number | undefined {
  return s === undefined ? undefined : Number(s);
}

/** A four-digit year in the file name ("notes-2026-11-26.md", "2026 review.md"), or undefined. */
export function yearFromFileName(fileName: string): number | undefined {
  const m = /(?<!\d)((?:19|20)\d{2})(?!\d)/.exec(baseName(fileName));
  return m ? Number(m[1]) : undefined;
}

/** A full YYYY-MM-DD date in the file name, or undefined. */
export function dateFromFileName(fileName: string): string | undefined {
  const m = ISO_DATE.exec(baseName(fileName));
  return m && isIsoDate(m[0]) ? m[0] : undefined;
}

/**
 * YYYY-MM-DD for a matched date. A date written without a year takes the year from the file name;
 * with no year there either, or for an impossible date (31 February), it throws INVALID_FORMAT.
 */
export function resolveDate(m: DateMatch, fileName: string, written: string): string {
  const year = m.year ?? yearFromFileName(fileName);
  if (year === undefined) {
    throw new MemoryError("INVALID_FORMAT", `The date "${written}" has no year.`, {
      hint: "Write the year in the note's date line (for example 26 Nov 2026) or put it in the file name (for example product-sync-2026-11-26.md).",
    });
  }
  const iso = `${String(year).padStart(4, "0")}-${pad2(m.month)}-${pad2(m.day)}`;
  if (!isIsoDate(iso)) {
    throw new MemoryError("INVALID_FORMAT", `"${written}" is not a real calendar date.`, {
      hint: "Use YYYY-MM-DD, or a day and month name such as 26 Nov 2026. Dates with slashes are read day first (26/11/2026).",
    });
  }
  return iso;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** The first date in `s` as YYYY-MM-DD, or null when `s` holds none. Throws like resolveDate. */
export function parseDateIn(s: string, fileName: string): string | null {
  const m = matchDate(s);
  return m ? resolveDate(m, fileName, s.slice(m.index, m.index + m.length)) : null;
}

const WEEKDAY = /\b(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b\.?/gi;
const CLOCK = /\b\d{1,2}(?:[:.]\d{2}){1,2}\s*(?:am|pm)?\b|\b\d{1,2}\s*(?:am|pm)\b/gi;
const ZONE = /\b(?:gmt|bst|utc|cet|cest|est|edt|pst|pdt)(?:\s*[+-]\s*\d{1,2}(?::?\d{2})?)?\b/gi;
const DATE_LINE_WORDS = /\b(?:date|meeting|released?|published|shipped|on|at|from|to|until|and|the)\b/gi;

/**
 * True when a line is only a date (with weekday, times, time zone and joining words such as
 * "Mon, 23 Nov 2026 \u00B7 09:30 to 10:00" or "Released on 3 December 2026"), so it can be read as the
 * note's date line rather than a statement that mentions a date.
 */
export function isDateLine(line: string): boolean {
  const m = matchDate(line);
  if (!m) return false;
  const rest = (line.slice(0, m.index) + " " + line.slice(m.index + m.length))
    .replace(WEEKDAY, " ")
    .replace(CLOCK, " ")
    .replace(ZONE, " ")
    .replace(DATE_LINE_WORDS, " ");
  return !/[\p{L}\p{N}]/u.test(rest);
}

/** What may follow a note's date on its header line: a separator, a time or a list of who was there. */
const AFTER_HEADER_DATE = /^(?:\s*$|\s*[,;|\u00B7\u2022(\u2013\u2014-]|\s+(?:at|from|with|by)\b|\s+\d{1,2}[:.]\d{2})/i;

/**
 * The date a header line opens with, and what follows it: "27 Nov 2026, Alex Example and Jonah Pike",
 * "Tuesday 24 November 2026 at 15:00 with Fiona", "On 3 Dec 2026 - notes". Only a weekday or joining
 * words may come before the date, and a separator, a time or "with"/"by" after it, so a sentence that
 * starts with a date ("1 January 2027 is when the price rises") is not a header. Null otherwise.
 */
export function leadingDate(line: string): { match: DateMatch; rest: string } | null {
  const m = matchDate(line);
  if (!m) return null;
  const before = line.slice(0, m.index).replace(WEEKDAY, " ").replace(DATE_LINE_WORDS, " ");
  if (/[\p{L}\p{N}]/u.test(before)) return null;
  const after = line.slice(m.index + m.length);
  if (!AFTER_HEADER_DATE.test(after)) return null;
  return { match: m, rest: after.replace(/^[\s,;|\u00B7\u2022\u2013\u2014-]+/, "").trim() };
}

/**
 * The date of a header-like line (a date line, or a line that opens with a date as leadingDate reads
 * it) as YYYY-MM-DD, or null when the line is not one or its date cannot be read in full (no year here
 * or in the file name, or an impossible date): a header guess must never fail a note that may still
 * have its date somewhere else.
 */
export function headerDate(line: string, fileName: string): { date: string; rest: string } | null {
  const lead = leadingDate(line);
  const m = lead?.match ?? (isDateLine(line) ? matchDate(line) : null);
  if (!m) return null;
  try {
    return { date: resolveDate(m, fileName, line.slice(m.index, m.index + m.length)), rest: lead?.rest ?? "" };
  } catch (e) {
    if (e instanceof MemoryError) return null;
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Fields ("Owner: Hana Sato") and name lists
// ---------------------------------------------------------------------------

/** "Key: value" with a short key of letters and spaces; the key is returned lower-case with single spaces. */
export function parseField(line: string): { key: string; value: string } | null {
  const m = /^([\p{L}][\p{L} ]{0,29}?)\s*:\s*(\S.*)$/u.exec(line);
  return m ? { key: m[1]!.toLowerCase().replace(/\s+/g, " "), value: m[2]!.trim() } : null;
}

/** "Alex Example, Priya Natarajan and Tom <tom@x.example>" as names, email addresses in brackets removed. */
export function splitNames(value: string): string[] {
  // No leading or trailing \s* in these patterns: on a long run of spaces they would be quadratic; trim instead.
  const names = value
    .replace(/[<(][^<>()\s]+@[^<>()\s]+[>)]/g, "")
    .split(/,|;|\s&\s|\band\b/i)
    .map((n) => n.trim())
    .filter((n) => n.length > 0);
  return [...new Set(names)];
}

/** A note after a name that marks the note's owner: "Alex Example (Me)", "Hana (host)". */
const OWNER_MARK = /^(?:me|myself|you|owner|note owner|host|organiser|organizer|note taker|notes)$/i;

/**
 * An attendee list as names, with a bracketed note after a name read rather than kept: "Alex Example
 * (Me), Fiona Marsh (Wellway)" gives the names "Alex Example" and "Fiona Marsh", and "Alex Example" as
 * the owner because "(Me)" marks him. Email addresses are removed as splitNames does.
 */
export function readAttendees(value: string): { names: string[]; owner?: string } {
  let owner: string | undefined;
  const names: string[] = [];
  for (const raw of splitNames(value)) {
    const m = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(raw);
    const name = (m ? m[1]! : raw).trim();
    if (name === "") continue;
    if (m && OWNER_MARK.test(m[2]!.trim())) owner ??= name;
    names.push(name);
  }
  return { names: [...new Set(names)], ...(owner ? { owner } : {}) };
}

/**
 * True when every entry of a list reads as a person's name (one to four capitalised words, a bracketed
 * note or address after it allowed): "Alex Example and Jonah Pike" is a list of people, "notes from
 * Alex's catch-up" is not.
 */
export function isNameList(value: string): boolean {
  const names = readAttendees(value).names;
  const word = String.raw`\p{Lu}[\p{L}\p{M}'’.-]*`;
  const person = new RegExp(String.raw`^${word}(?:\s+${word}){0,3}$`, "u");
  return names.length > 0 && names.every((n) => person.test(n));
}

// ---------------------------------------------------------------------------
// Granola note links
// ---------------------------------------------------------------------------

const GRANOLA_URL = String.raw`https?://(?:[a-z0-9-]+\.)*granola\.ai(?:[/?#][^\s<>()\]]*)?`;
// A trailing Granola link: as a markdown link, an autolink or a bare URL, with an optional joining mark before it.
const TRAILING_GRANOLA_LINK = new RegExp(
  String.raw`(?:[-|\u00B7:]\s*)?(?:\[[^[\]\n]*\]\(\s*<?(${GRANOLA_URL})>?\s*\)|<(${GRANOLA_URL})>|(${GRANOLA_URL}))\s*$`,
  "i",
);

const LINK_TAIL = 2048;

/** The line with a trailing Granola note or transcript link removed, and the link's URL if there was one. */
export function stripGranolaLink(line: string): { text: string; url?: string } {
  // Only the tail can hold a trailing link; searching all of a 1 MiB line would be quadratic.
  const offset = Math.max(0, line.length - LINK_TAIL);
  const m = TRAILING_GRANOLA_LINK.exec(line.slice(offset));
  if (!m) return { text: line };
  return { text: line.slice(0, offset + m.index).trimEnd(), url: m[1] ?? m[2] ?? m[3] };
}

/**
 * True when a line exists only to carry a Granola link ("[Open in Granola](https://notes.granola.ai/d/...)",
 * "Chat with meeting transcript: https://notes.granola.ai/t/..."): nothing but a short label before it.
 */
export function isGranolaLinkLine(line: string): boolean {
  const { text, url } = stripGranolaLink(line);
  if (!url) return false;
  const label = cleanInline(text);
  return label === "" || label.endsWith(":") || label.split(/\s+/).length <= 6;
}

/**
 * The note id from a Granola URL when it is clearly an id (a UUID, a "not_" id, or a 12 to 32 character
 * run of letters and digits with at least one of each), lower-cased with "_" as "-" to fit the src grammar.
 */
export function granolaIdFromUrl(url: string): string | undefined {
  const path = url.replace(/[?#].*$/, "").replace(/\/+$/, "");
  const last = path.slice(path.lastIndexOf("/") + 1);
  const clearlyId =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(last) ||
    /^not_[A-Za-z0-9]{14}$/.test(last) ||
    /^(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{12,32}$/i.test(last);
  return clearlyId ? last.toLowerCase().replace(/_/g, "-") : undefined;
}

// ---------------------------------------------------------------------------
// Markdown structure
// ---------------------------------------------------------------------------

export interface MdItem {
  /** Plain text of the bullet or paragraph line(s), inline markdown removed. */
  text: string;
  bullet: boolean;
}

export interface MdBlock {
  /** Heading text, inline markdown removed; "" for the preamble before the first section heading. */
  heading: string;
  items: MdItem[];
}

export interface MdDoc {
  /** The first heading when it opens the document (only with takeTitle). */
  title?: string;
  /** Preamble first (heading ""), then one block per heading, in document order. */
  blocks: MdBlock[];
  /** Ids of Granola notes linked from link-only lines, in order. */
  granolaIds: string[];
}

export type MdLine =
  | { kind: "blank" }
  | { kind: "skip" }
  | { kind: "heading"; text: string }
  | { kind: "bullet"; text: string; indent: number }
  | { kind: "text"; text: string; indent: number };

const ATX_HEADING = /^\s{0,3}#{1,6}(?:\s+(.*))?$/;
const BOLD_HEADING = /^\s{0,3}(?:\*\*|__)([^*_\n]+?)(?:\*\*|__)\s*:?\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const FENCE = /^\s{0,3}(?:```|~~~)/;
// Tested on the line with whitespace removed, which keeps the pattern free of adjacent \s* runs.
const TABLE_SEPARATOR = /^\|?:?-{2,}:?(?:\|:?-{2,}:?)+\|?$/;
const BULLET = /^(\s*)(?:[-*+\u2022\u25AA\u25E6\u2023]|\d{1,3}[.)])\s+(.*)$/;
const CHECKBOX = /^\[[ xX]\]\s+/;
const SETEXT = /^\s{0,3}=+\s*$/;

/** "Heading ##" as "Heading". A loop, not a regex: `\s+#+\s*$` is quadratic on a long run of spaces. */
function stripClosingHashes(s: string): string {
  const t = s.trimEnd();
  let i = t.length;
  while (i > 0 && t[i - 1] === "#") i--;
  if (i === t.length || i === 0) return i === 0 ? "" : t;
  return /\s/.test(t[i - 1]!) ? t.slice(0, i).trimEnd() : t;
}

/** The markdown role of one raw line; blockquote markers are ignored, rules, fences and table separators skipped. */
export function classifyLine(raw: string): MdLine {
  const line = raw.replace(/^(\s*)(?:>\s?)+/, "$1");
  if (line.trim() === "") return { kind: "blank" };
  if (RULE.test(line) || FENCE.test(line) || TABLE_SEPARATOR.test(line.replace(/\s+/g, ""))) return { kind: "skip" };
  const atx = ATX_HEADING.exec(line);
  if (atx) return { kind: "heading", text: stripClosingHashes(atx[1] ?? "") };
  const bold = BOLD_HEADING.exec(line);
  if (bold) return { kind: "heading", text: bold[1]! };
  const bullet = BULLET.exec(line);
  if (bullet) return { kind: "bullet", text: bullet[2]!.replace(CHECKBOX, ""), indent: bullet[1]!.length };
  const indent = /^\s*/.exec(line)![0].length;
  const table = /^\s*\|(.*)\|\s*$/.exec(line);
  return { kind: "text", text: table ? table[1]!.split("|").map((c) => c.trim()).join(" | ") : line.trim(), indent };
}

/**
 * Whether a text line continues the item above it rather than starting a new one: an indented line
 * under a bullet, or a hard-wrapped sentence (the line above has no closing punctuation and this one
 * starts in lower case). "Key: value" lines always start a new item.
 */
function continues(prev: MdItem, line: { text: string; indent: number }): boolean {
  if (parseField(line.text)) return false;
  if (prev.bullet && line.indent > 0) return true;
  return !/[.!?:;]$/.test(prev.text) && /^\p{Ll}/u.test(line.text);
}

/**
 * Markdown as blocks of items. Bullets and paragraph lines become items (wrapped lines joined), link-only
 * Granola lines are dropped (their ids kept), trailing Granola links are removed from items, and every item
 * and heading goes through cleanInline. Empty items are dropped; empty blocks are kept for the caller to judge.
 * With joinLines false every line is its own item (typed notes, where a line break ends a thought).
 */
export function parseMarkdown(body: string, opts: { takeTitle: boolean; joinLines?: boolean }): MdDoc {
  const raw = sanitiseBody(body).split("\n");
  const doc: MdDoc = { blocks: [{ heading: "", items: [] }], granolaIds: [] };
  let current = doc.blocks[0]!;
  let seenContent = false;
  let prevWasItem = false;

  for (let i = 0; i < raw.length; i++) {
    const rawLine = raw[i]!;
    if (isGranolaLinkLine(rawLine.replace(BULLET, "$2"))) {
      const id = granolaIdFromUrl(stripGranolaLink(rawLine).url!);
      if (id) doc.granolaIds.push(id);
      prevWasItem = false;
      continue;
    }
    let line = classifyLine(rawLine);
    if (line.kind === "text" && SETEXT.test(raw[i + 1] ?? "")) {
      line = { kind: "heading", text: line.text };
      i++;
    }
    if (line.kind === "blank" || line.kind === "skip") {
      prevWasItem = false;
      continue;
    }
    if (line.kind === "heading") {
      const text = cleanInline(stripGranolaLink(line.text).text).replace(/:$/, "");
      if (opts.takeTitle && !seenContent && doc.title === undefined) doc.title = text;
      else {
        current = { heading: text, items: [] };
        doc.blocks.push(current);
      }
      seenContent = true;
      prevWasItem = false;
      continue;
    }
    seenContent = true;
    const text = cleanInline(stripGranolaLink(line.text).text);
    if (text === "") continue;
    const prev = current.items[current.items.length - 1];
    if (line.kind === "text" && opts.joinLines !== false && prev && prevWasItem && continues(prev, { text, indent: line.indent })) {
      prev.text = `${prev.text} ${text}`;
      continue;
    }
    current.items.push({ text, bullet: line.kind === "bullet" });
    prevWasItem = true;
  }
  return doc;
}
