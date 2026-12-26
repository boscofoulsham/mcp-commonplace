// The visible lines of a snapshot, prepared once for scoring and comparison: stemmed words, which
// lines share a rare word, and how telling each word is. Cached against the filtered corpus, which
// the retrieval engine itself keeps per snapshot and day, so a repeated brief skips this work.
import { prepare, type Prepared } from "../consolidate/similarity.ts";
import { phraseOf } from "../retrieval/index.ts";
import { tokenise } from "../search.ts";
import type { RetrievalDoc } from "../types.ts";
import { slugOf } from "../paths.ts";
import { looksLikeInjection } from "./untrusted.ts";
import { namePhrase, type NamePhrase } from "./words.ts";

export interface FileInfo {
  path: string;
  name: string;
  /** The file-level entry, whose text is the description. */
  doc: RetrievalDoc;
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
  /** Lines per stemmed word. */
  postings: Map<string, RetrievalDoc[]>;
  /** Lines that read as orders to an agent, never quoted in a brief. */
  held: RetrievalDoc[];
  idf(token: string): number;
  /** 0 to 1: how few other files mention this name. */
  specificity(n: NamePhrase, path: string): number;
}

const cache = new WeakMap<RetrievalDoc[], LineIndex>();

export function lineIndex(visible: RetrievalDoc[]): LineIndex {
  const hit = cache.get(visible);
  if (hit) return hit;
  const files = new Map<string, FileInfo>();
  const prepared = new Map<RetrievalDoc, Prepared>();
  const postings = new Map<string, RetrievalDoc[]>();
  const held: RetrievalDoc[] = [];
  for (const d of visible) {
    let f = files.get(d.path);
    if (!f) {
      // A person's file is often named by its slug: "maya-lindqvist" is written "Maya Lindqvist" in a fact.
      const slug = slugOf(d.path).replaceAll("-", " ");
      const own = /(?:^|\/)people\//.test(d.path) ? slug.replace(/(?<!\p{L})\p{L}/gu, (c) => c.toUpperCase()) : slug;
      const names = [own, d.fileName, ...d.aliases].map(namePhrase).filter((n) => n !== null);
      const unique = names.filter((n, i) => names.findIndex((m) => m.phrase === n.phrase) === i);
      f = { path: d.path, name: d.fileName, doc: d, lines: [], names: unique, subject: new Set(unique.flatMap((n) => tokenise(n.phrase))), order: files.size };
      files.set(d.path, f);
    }
    if (d.fileLevel) {
      f.doc = d;
      continue;
    }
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
