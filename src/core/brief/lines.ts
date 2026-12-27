// The visible lines of a snapshot, prepared once for scoring and comparison: stemmed words, which
// lines share a rare word, and how telling each word is. Cached against the filtered corpus, which
// the retrieval engine itself keeps per snapshot and day, so a repeated brief skips this work.
import { prepare, type Prepared } from "../consolidate/similarity.ts";
import { phraseOf } from "../retrieval/index.ts";
import { statsOf } from "../retrieval/bm25.ts";
import { tokenise } from "../search.ts";
import type { RetrievalDoc, Snapshot } from "../types.ts";
import { factLineMeta, parseMemoryFile } from "../format.ts";
import { projectNameOf, slugOf } from "../paths.ts";
import { isFactStale } from "../staleness.ts";
import { isLiveAt, isoDay } from "../temporal.ts";
import { leadTime } from "./log-time.ts";
import { numberedFact, readSource, type CodeBlock, type SourceNotes, type Tail } from "./source.ts";
import { looksLikeInjection } from "./untrusted.ts";
import { namePhrase, type NamePhrase } from "./words.ts";

export interface LogLine {
  doc: RetrievalDoc;
  /** "2026-12-26 09:05", or the day and a space. Sorts as text. */
  when: string;
  /** Written down as an entry, with a day. The other lines of a log can be facts that stand. */
  entry: boolean;
}

export interface FileInfo {
  path: string;
  /** Safe to show: the path when the name reads as an order to an AI. */
  name: string;
  /** Safe to show: empty when it reads as an order to an AI. */
  description: string;
  /** The file-level entry. */
  doc: RetrievalDoc;
  blocks: CodeBlock[];
  /** Current lines, in file order, without the ones held back as untrusted. */
  lines: RetrievalDoc[];
  names: NamePhrase[];
  /** Stemmed words of the file's name and aliases: what its lines are about without saying so. */
  subject: Set<string>;
  order: number;
  /** Its lines, newest first, when the file is a log: many lines that start with the day they were written. Else null. */
  log(): LogLine[] | null;
}

export interface LineIndex {
  files: Map<string, FileInfo>;
  prepared: Map<RetrievalDoc, Prepared>;
  /** The line as the brief shows it, for a line as search returns it. */
  shownAs: Map<RetrievalDoc, RetrievalDoc>;
  /** File lines that a shown line covers besides its own, because the sentence wraps. */
  wrapped: Map<RetrievalDoc, number[]>;
  /** What a current line will be replaced by, and when, soonest first. */
  planned: Map<RetrievalDoc, RetrievalDoc[]>;
  /** The replaced line that a line's wrapped text may belong to instead (see source.ts). */
  mayBelongTo: Map<RetrievalDoc, number>;
  /** The closed line that text without an indent stands directly under. It is shown, since it may be a fact of its own. */
  underClosed: Map<RetrievalDoc, number>;
  /** Whether the line is a bullet or numbered item, not a label over a list. */
  isItem(d: RetrievalDoc): boolean;
  /** Lines per stemmed word. */
  postings: Map<string, RetrievalDoc[]>;
  /** Lines that read as orders to an agent, never quoted in a brief. */
  held: RetrievalDoc[];
  idf(token: string): number;
  /** 0 to 1: how few other files mention this name. */
  specificity(n: NamePhrase, path: string): number;
}

const cache = new WeakMap<RetrievalDoc[], LineIndex>();

/**
 * What a line or a file gives by itself. buildCorpus hands out the same docs until their file, or the day, changes,
 * so after a write only the changed file is read again.
 */
const wholeOf = new WeakMap<RetrievalDoc, { doc: RetrievalDoc; tail?: Tail; held: boolean } | null>();
const preparedOf = new WeakMap<RetrievalDoc, Prepared>();
const sourceOf = new WeakMap<RetrievalDoc, SourceNotes & { inTail: Set<number> }>();
/** By a file's entry: all its shown lines as one phrase, and the words in it. */
const textOf = new WeakMap<RetrievalDoc, { phrase: string; words: Set<string> }>();

function prepareLine(d: RetrievalDoc): Prepared {
  let p = preparedOf.get(d);
  if (!p) preparedOf.set(d, (p = prepare(d.text, statsOf(d).tf.keys())));
  return p;
}

function fileText(f: FileInfo): { phrase: string; words: Set<string> } {
  let t = textOf.get(f.doc);
  if (!t) {
    const words = new Set<string>();
    const phrases = f.lines.map((l) => {
      const s = statsOf(l);
      for (const w of s.words) words.add(w);
      return s.phrase.trim();
    });
    textOf.set(f.doc, (t = { phrase: ` ${phrases.filter((p) => p !== "").join(" ")} `, words }));
  }
  return t;
}

/** One line of plain text: whatever stands in memory or in the input cannot start a line of its own. */
export function oneLine(text: string, max = 300): string {
  const t = text.replace(/[\s\u0085]+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 3).replace(/[\ud800-\udbff]$/, "").trimEnd()}...`; // never half an emoji
}

const HEADING_SEPARATOR = " > ";

/** Before key: and until: existed, replaced facts were moved under a History heading. */
export function isPastSection(section: string | undefined): boolean {
  return (section ?? "").split(HEADING_SEPARATOR).some((h) => /^(?:history|archive|old)$/i.test(h.trim()));
}

/** Two headings of one file are two subjects ("Hull Textiles", "Leeds Foam"), unless one holds the past of the other. */
export function underOtherHeading(a: RetrievalDoc, b: RetrievalDoc): boolean {
  return a.path === b.path && a.section !== b.section && !isPastSection(a.section) && !isPastSection(b.section);
}

/** A log has this many lines that start with a day, and they are this much of it. */
const LOG_LINES = 6;
const LOG_SHARE = 0.3;
/** Or it says so in its name, and then the day each line was recorded will do. */
const LOG_NAME = /(?:^|-)(?:log|progress|status|changelog|worklog|logbook|journal|diary)(?:-|$)/;

/**
 * The lines of a log by the day and time they start with. A line without one stands where the line written before it
 * stands: the day it was recorded says little, because a whole log is often brought in on one day. The file is read
 * from its end, or from its top when the newest days stand there.
 */
function newestFirst(path: string, lines: RetrievalDoc[], today: string): LogLine[] | null {
  if (lines.length < LOG_LINES) return null;
  // A day after the one the line was recorded on, or after today, is what it plans, not when it was written.
  let times = lines.map((d) => leadTime(d.text)).map((t, i) => (t && t.day <= (lines[i]!.at ?? today) ? t : null));
  const led = times.filter(Boolean).length;
  if (led < LOG_LINES || led < lines.length * LOG_SHARE) {
    if (!LOG_NAME.test(slugOf(path))) return null;
    times = times.map((t, i) => t ?? (lines[i]!.at ? { day: lines[i]!.at, time: "" } : null));
  }
  const keyed = lines.map((d, i) => ({ d, key: times[i] ? `${times[i].day} ${times[i].time}` : "", entry: times[i] !== null }));
  const keys = keyed.filter((k) => k.key !== "").map((k) => k.key);
  const falls = keys.filter((k, i) => i > 0 && k < keys[i - 1]!).length;
  const rises = keys.filter((k, i) => i > 0 && k > keys[i - 1]!).length;
  if (falls > rises) keyed.reverse();
  let last = "";
  const placed = keyed.map(({ d, key, entry }, i) => {
    // "2026-12-26 " after "2026-12-26 09:05": the same day, and written later.
    if (key === "" || (key.endsWith(" ") && last.startsWith(key))) key = last;
    last = key;
    return { doc: d, when: key, entry, i };
  });
  return placed.sort((a, b) => (a.when === b.when ? b.i - a.i : a.when > b.when ? -1 : 1)).map(({ doc, when, entry }) => ({ doc, when, entry }));
}

/** `corpus` is every line of `snapshot`, `visible` the ones current on `now`. */
export function lineIndex(visible: RetrievalDoc[], corpus: RetrievalDoc[], snapshot: Snapshot, now: Date): LineIndex {
  const hit = cache.get(visible);
  if (hit) return hit;
  const today = isoDay(now);
  const files = new Map<string, FileInfo>();
  const prepared = new Map<RetrievalDoc, Prepared>();
  const postings = new Map<string, RetrievalDoc[]>();
  const held: RetrievalDoc[] = [];
  const shownAs: LineIndex["shownAs"] = new Map();
  const wrapped: LineIndex["wrapped"] = new Map();
  const sections = new Map<string[], string>();
  const contents = new Map(snapshot.files.map((f) => [f.path, f.content]));
  const planned: LineIndex["planned"] = new Map();
  const mayBelongTo: LineIndex["mayBelongTo"] = new Map();
  const underClosed: LineIndex["underClosed"] = new Map();
  const sources = new Map<string, SourceNotes & { inTail: Set<number> }>();
  const starts = (d: RetrievalDoc): string => d.from ?? d.at ?? "";
  /** The line as a reader needs it: its whole sentence on one line, under its headings. Null when it is part of another. */
  const whole = (raw: RetrievalDoc): { doc: RetrievalDoc; held: boolean } | null => {
    let w = wholeOf.get(raw);
    if (w === undefined) wholeOf.set(raw, (w = readWhole(raw)));
    if (w?.tail) wrapped.set(w.doc, w.tail.lines);
    if (w?.tail?.mayBelongTo) mayBelongTo.set(w.doc, w.tail.mayBelongTo);
    return w;
  };
  const readWhole = (raw: RetrievalDoc): { doc: RetrievalDoc; tail?: Tail; held: boolean } | null => {
    const source = sources.get(raw.path)!;
    if (source.inTail.has(raw.line)) return null;
    const tail = source.tails.get(raw.line);
    const headings = source.headings.get(raw.line) ?? [];
    let section = sections.get(headings);
    if (section === undefined) {
      // A heading that only repeats the file's name says nothing.
      const own = [phraseOf(raw.fileName), phraseOf(slugOf(raw.path))];
      const telling = headings.filter((h) => !own.includes(phraseOf(h)));
      section = telling.map((h) => (looksLikeInjection(h) ? "(heading held back)" : oneLine(h, 200))).join(HEADING_SEPARATOR);
      sections.set(headings, section);
    }
    const numbered = raw.tag === null ? numberedFact(raw.text, raw.line) : null;
    const d = { ...raw, tag: numbered?.tag ?? raw.tag, text: [numbered?.text ?? raw.text, tail?.text ?? ""].join(" ").trim().replace(/[\v\f\r\u0085\u2028\u2029]+/g, " ") };
    if (section) d.section = section;
    else delete d.section;
    const { at, id, key, from, until, superseded_by } = { ...(numbered ? factLineMeta(raw.text) : {}), ...tail?.meta };
    if (at) Object.assign(d, { at, stale: isFactStale({ at }, parseMemoryFile(contents.get(d.path) ?? "").frontmatter, d.path, now) });
    Object.assign(d, id && { lineId: id }, key && { key }, from && { from }, until && { until }, superseded_by && { supersededBy: superseded_by });
    return { doc: d, ...(tail ? { tail } : {}), held: looksLikeInjection(d.text) };
  };
  const later = new Map<string, RetrievalDoc>();
  const closed = new Set<string>();
  for (const raw of visible) {
    let d = raw;
    let f = files.get(d.path);
    if (!f) {
      // A person's file is often named by its slug: "maya-lindqvist" is written "Maya Lindqvist" in a fact.
      const slug = slugOf(d.path).replaceAll("-", " ");
      const own = /(?:^|\/)people\//.test(d.path) ? slug.replace(/(?<!\p{L})\p{L}/gu, (c) => c.toUpperCase()) : slug;
      const project = projectNameOf(d.path, d.fileName)?.replaceAll("-", " ") ?? "";
      const names = [own, d.fileName, project, ...d.aliases].map(namePhrase).filter((n): n is NamePhrase => n !== null && !looksLikeInjection(n.raw));
      const unique = names.filter((n, i) => names.findIndex((m) => m.phrase === n.phrase) === i);
      let source = d.fileLevel ? sourceOf.get(d) : undefined;
      if (!source) {
        const notes = readSource(contents.get(d.path) ?? "");
        source = { ...notes, inTail: new Set([...notes.tails.values()].flatMap((t) => t.lines)) };
        if (d.fileLevel) sourceOf.set(d, source);
      }
      sources.set(d.path, source);
      const name = looksLikeInjection(d.fileName) ? d.path : d.fileName;
      f = { path: d.path, name, description: looksLikeInjection(d.description) ? "" : d.description, doc: d, blocks: source.blocks, lines: [], names: unique, subject: new Set(unique.flatMap((n) => tokenise(n.phrase))), order: files.size, log: () => null };
      const lines = f.lines;
      let log: LogLine[] | null | undefined;
      f.log = () => (log === undefined ? (log = newestFirst(d.path, lines, today)) : log);
      files.set(d.path, f);
    }
    if (d.fileLevel) {
      f.doc = d;
      continue;
    }
    const shown = whole(raw);
    // Shown with its bullet, or closed by a date the corpus did not see.
    if (!shown || !isLiveAt(shown.doc, today)) continue;
    d = shown.doc;
    shownAs.set(raw, d);
    if (shown.held) {
      held.push(d);
      continue;
    }
    f.lines.push(d);
    const p = prepareLine(d);
    prepared.set(d, p);
    for (const t of p.set) {
      const list = postings.get(t);
      if (list) list.push(d);
      else postings.set(t, [d]);
    }
  }
  for (const raw of corpus) {
    if (raw.fileLevel || shownAs.has(raw) || !files.has(raw.path)) continue;
    const d = whole(raw)?.doc;
    if (d && starts(d) > today) later.set(`${d.path}#${d.lineId}`, d);
    else if (d) closed.add(`${d.path}:${d.line}`);
  }
  for (const d of prepared.keys()) {
    if (sources.get(d.path)!.under.has(d.line) && closed.has(`${d.path}:${d.line - 1}`)) underClosed.set(d, d.line - 1);
  }
  if (later.size > 0) {
    for (const d of [...prepared.keys()]) {
      const plan: RetrievalDoc[] = [];
      for (let next = d.supersededBy; next; ) {
        const p = later.get(`${d.path}#${next}`);
        if (!p || plan.includes(p)) break;
        if (looksLikeInjection(p.text)) {
          held.push(p);
          break;
        }
        plan.push(p);
        next = p.supersededBy;
      }
      if (plan.length > 0) planned.set(d, plan);
    }
  }
  // Words in file names and descriptions are known words too, though they are rarer than any line word.
  const known = new Set<string>();
  for (const f of files.values()) {
    for (const t of f.subject) known.add(t);
    for (const t of tokenise(f.doc.description)) known.add(t);
  }
  const n = Math.max(prepared.size, 1);
  const top = Math.log(1 + n / 0.5);
  const texts = [...files.values()].map((f) => ({ path: f.path, ...fileText(f) }));
  const specific = new Map<string, number>();
  // Asked for thousands of times per brief when lines are compared.
  const weights = new Map([...postings].map(([t, l]) => [t, Math.log(1 + (n - l.length + 0.5) / (l.length + 0.5)) / top]));
  const index: LineIndex = {
    files,
    prepared,
    shownAs,
    wrapped,
    planned,
    mayBelongTo,
    underClosed,
    isItem: (d) => !sources.get(d.path)?.loose.has(d.line),
    postings,
    held,
    idf: (t) => weights.get(t) ?? (known.has(t) ? 1 : 0),
    specificity: (name, path) => {
      const key = `${path}\u0000${name.phrase}`;
      let s = specific.get(key);
      if (s === undefined) {
        // Files of one project count as one place, so a project's own files do not make its name common.
        const own = projectOf(path);
        // Looking for one word first spares a search through the whole text.
        const word = name.phrase.split(" ", 1)[0]!;
        const elsewhere = texts.filter((t) => t.words.has(word) && t.path !== path && !(own && projectOf(t.path) === own) && t.phrase.includes(` ${name.phrase} `)).length;
        // In a handful of files one mention elsewhere says nothing about how common a name is.
        const size = Math.max(files.size, 20);
        s = Math.min(1, 0.3 + 1.4 * Math.max(0, Math.log(size / (1 + elsewhere)) / Math.log(size)));
        specific.set(key, s);
      }
      return s;
    },
  };
  cache.set(visible, index);
  return index;
}

/** Keys are only unique inside a file, and "status" or "role" is used by many: a project's files share theirs, a person's file has its own. */
export function keyScope(path: string): string | null {
  return projectOf(path) ?? (path.startsWith("people/") ? path : null);
}

/** "projects/<slug>/" for a file inside a project, else null. */
export function projectOf(path: string): string | null {
  const m = /^projects\/[^/]+\//.exec(path);
  return m ? m[0] : null;
}
