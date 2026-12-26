// The visible lines of a snapshot, prepared once for scoring and comparison: stemmed words, which
// lines share a rare word, and how telling each word is. Cached against the filtered corpus, which
// the retrieval engine itself keeps per snapshot and day, so a repeated brief skips this work.
import { prepare, type Prepared } from "../consolidate/similarity.ts";
import { phraseOf } from "../retrieval/index.ts";
import { tokenise } from "../search.ts";
import type { RetrievalDoc, Snapshot } from "../types.ts";
import { slugOf } from "../paths.ts";
import { readSource, type CodeBlock, type SourceNotes } from "./source.ts";
import { looksLikeInjection } from "./untrusted.ts";
import { namePhrase, type NamePhrase } from "./words.ts";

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
}

export interface LineIndex {
  files: Map<string, FileInfo>;
  prepared: Map<RetrievalDoc, Prepared>;
  /** The line as the brief shows it, for a line as search returns it. */
  shownAs: Map<RetrievalDoc, RetrievalDoc>;
  /** File lines that a shown line covers besides its own, because the sentence wraps. */
  wrapped: Map<RetrievalDoc, number[]>;
  /** Lines per stemmed word. */
  postings: Map<string, RetrievalDoc[]>;
  /** Lines that read as orders to an agent, never quoted in a brief. */
  held: RetrievalDoc[];
  idf(token: string): number;
  /** 0 to 1: how few other files mention this name. */
  specificity(n: NamePhrase, path: string): number;
}

const cache = new WeakMap<RetrievalDoc[], LineIndex>();

/** One line of plain text: whatever stands in memory or in the input cannot start a line of its own. */
export function oneLine(text: string, max = 300): string {
  const t = text.replace(/[\s\u0085]+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 3).trimEnd()}...`;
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

/** `visible` must come from `snapshot`. */
export function lineIndex(visible: RetrievalDoc[], snapshot: Snapshot): LineIndex {
  const hit = cache.get(visible);
  if (hit) return hit;
  const files = new Map<string, FileInfo>();
  const prepared = new Map<RetrievalDoc, Prepared>();
  const postings = new Map<string, RetrievalDoc[]>();
  const held: RetrievalDoc[] = [];
  const shownAs: LineIndex["shownAs"] = new Map();
  const wrapped: LineIndex["wrapped"] = new Map();
  const sections = new Map<string[], string>();
  const contents = new Map(snapshot.files.map((f) => [f.path, f.content]));
  const sources = new Map<string, SourceNotes & { tails: Set<number> }>();
  for (const raw of visible) {
    let d = raw;
    let f = files.get(d.path);
    if (!f) {
      // A person's file is often named by its slug: "maya-lindqvist" is written "Maya Lindqvist" in a fact.
      const slug = slugOf(d.path).replaceAll("-", " ");
      const own = /(?:^|\/)people\//.test(d.path) ? slug.replace(/(?<!\p{L})\p{L}/gu, (c) => c.toUpperCase()) : slug;
      const names = [own, d.fileName, ...d.aliases].map(namePhrase).filter((n): n is NamePhrase => n !== null && !looksLikeInjection(n.raw));
      const unique = names.filter((n, i) => names.findIndex((m) => m.phrase === n.phrase) === i);
      const source = readSource(contents.get(d.path) ?? "");
      sources.set(d.path, { ...source, tails: new Set([...source.wrapped.values()].flat().map((w) => w.line)) });
      const name = looksLikeInjection(d.fileName) ? d.path : d.fileName;
      f = { path: d.path, name, description: looksLikeInjection(d.description) ? "" : d.description, doc: d, blocks: source.blocks, lines: [], names: unique, subject: new Set(unique.flatMap((n) => tokenise(n.phrase))), order: files.size };
      files.set(d.path, f);
    }
    if (d.fileLevel) {
      f.doc = d;
      continue;
    }
    const source = sources.get(d.path)!;
    // Shown with its bullet, or gone with it when the bullet is closed.
    if (source.tails.has(d.line)) continue;
    const tail = source.wrapped.get(d.line) ?? [];
    const headings = source.headings.get(d.line) ?? [];
    let section = sections.get(headings);
    if (section === undefined) {
      // A heading that only repeats the file's name says nothing.
      const own = [phraseOf(d.fileName), phraseOf(slugOf(d.path))];
      const telling = headings.filter((h) => !own.includes(phraseOf(h)));
      section = telling.map((h) => (looksLikeInjection(h) ? "(heading held back)" : oneLine(h, 200))).join(HEADING_SEPARATOR);
      sections.set(headings, section);
    }
    d = { ...d, text: [d.text, ...tail.map((w) => w.text)].join(" ").replace(/[\v\f\r\u0085\u2028\u2029]+/g, " ") };
    if (section) d.section = section;
    else delete d.section;
    shownAs.set(raw, d);
    if (tail.length > 0) wrapped.set(d, tail.map((w) => w.line));
    if (looksLikeInjection(d.text)) {
      held.push(d);
      continue;
    }
    f.lines.push(d);
    const p = prepare(d.text);
    prepared.set(d, p);
    for (const t of p.set) {
      const list = postings.get(t);
      if (list) list.push(d);
      else postings.set(t, [d]);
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
  const texts = [...files.values()].map((f) => ` ${phraseOf(f.lines.map((l) => l.text).join(" \n "))} `);
  const paths = [...files.keys()];
  const specific = new Map<string, number>();
  // Asked for thousands of times per brief when lines are compared.
  const weights = new Map([...postings].map(([t, l]) => [t, Math.log(1 + (n - l.length + 0.5) / (l.length + 0.5)) / top]));
  const index: LineIndex = {
    files,
    prepared,
    shownAs,
    wrapped,
    postings,
    held,
    idf: (t) => weights.get(t) ?? (known.has(t) ? 1 : 0),
    specificity: (name, path) => {
      const key = `${path}\u0000${name.phrase}`;
      let s = specific.get(key);
      if (s === undefined) {
        // Files of one project count as one place, so a project's own files do not make its name common.
        const own = projectOf(path);
        const elsewhere = texts.filter((t, i) => paths[i] !== path && !(own && projectOf(paths[i]!) === own) && t.includes(` ${name.phrase} `)).length;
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
