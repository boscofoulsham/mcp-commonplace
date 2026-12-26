// Retrieval corpus (DESIGN 7.4): a snapshot turned into RetrievalDocs, one per searchable body line
// plus one file-level doc per memory file. Built once per snapshot and day, then cached, so a
// request spends its CPU on scoring rather than on YAML parsing.
import { currentDocumentPaths } from "../documents.ts";
import { computeLineId, parseFrontmatterAndBody, parseMemoryFile } from "../format.ts";
import { entryKind, parseDocumentPath, projectNameOf, slugOf } from "../paths.ts";
import { isFactStale } from "../staleness.ts";
import { isoDay } from "../temporal.ts";
import type { RetrievalDoc, Snapshot } from "../types.ts";

// Same rules as src/core/format.ts (fences and headings), which does not export them.
const FENCE = /^\s{0,3}(```|~~~)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
/** v1 searchSnapshot skips any trimmed line that starts like a heading, even when indented. */
const HEADING_LIKE = /^#{1,6}\s/;

/** Line id used by file-level docs, whose doc id is "<path>#file". */
export const FILE_LINE_ID = "file";

/**
 * How many snapshots (per day) keep a built corpus. Small: a server serves one head, and each one costs about 15 MB
 * for a memory of 800 KB, out of the 128 MB a Worker or Durable Object has.
 */
const CORPUS_CACHE_SIZE = 1;

interface CacheEntry {
  files: { path: string; version: string; content: string }[];
  docs: RetrievalDoc[];
}

/** Insertion-ordered, so the first key is the least recently used. */
const corpusCache = new Map<string, CacheEntry>();

/**
 * Whether a cached corpus was built from exactly these files. A real store's head already identifies its content (a
 * commit oid, or a hash of blob SHAs), but fixtures and hand-built snapshots often reuse a head such as "h", so the
 * files are compared too. The engine compares a string with itself by reference, and with an equal copy in one pass.
 */
function sameFiles(a: CacheEntry["files"], b: Snapshot["files"]): boolean {
  return a.length === b.length && a.every((f, i) => f.path === b[i]!.path && f.version === b[i]!.version && f.content === b[i]!.content);
}

/**
 * Docs per file, with the content they were parsed from, so after a write only the file that changed is parsed
 * again. Docs hold the version and how stale each line is, so both must match, and the day. Everything else derived
 * from a doc (its words, see bm25.ts) can then hang on the doc itself. Files gone from memory go when the day ends or
 * the cap is reached.
 */
const fileCache = new Map<string, { day: string; version: string; content: string; docs: RetrievalDoc[] }>();
const FILE_CACHE_SIZE = 2000;

function cachedDocs({ path, content, version }: Snapshot["files"][number], now: Date, build: () => RetrievalDoc[]): RetrievalDoc[] {
  const day = isoDay(now);
  const hit = fileCache.get(path);
  if (hit && hit.day === day && hit.version === version && hit.content === content) return hit.docs;
  const docs = build();
  if (fileCache.size >= FILE_CACHE_SIZE) fileCache.clear();
  fileCache.set(path, { day, version, content, docs });
  return docs;
}

/**
 * One RetrievalDoc per searchable body line and one file-level doc per memory file.
 *
 * Searchable lines are the ones v1 searchSnapshot scores, minus fenced code: fact lines (tagged or
 * untagged bullets) and plain paragraph lines; headings, blank lines, fence markers and lines inside
 * fences are skipped. Historical and superseded lines are included: filterCorpus decides per query.
 * Saved documents and stored files' metadata are searchable too (textDocs). Other paths (eval logs,
 * stray files) are skipped.
 *
 * Fact docs use the parser's stable id (explicit id: wins). Plain lines use computeLineId over the
 * trimmed line; a repeat within the file gets "-2", "-3" like repeated fact ids.
 *
 * Cached per head and UTC day (staleness depends on the day) and checked against the files
 * themselves. The returned array and its docs are frozen because they are shared between callers,
 * and the lexical index is cached against the array's identity.
 */
export function buildCorpus(snapshot: Snapshot, now: Date): RetrievalDoc[] {
  const key = `${snapshot.head}\u0000${isoDay(now)}`;
  const hit = corpusCache.get(key);
  if (hit && sameFiles(hit.files, snapshot.files)) {
    corpusCache.delete(key);
    corpusCache.set(key, hit);
    return hit.docs;
  }
  const docs = docsOf(snapshot.files, now);
  corpusCache.delete(key);
  corpusCache.set(key, { files: snapshot.files.map(({ path, version, content }) => ({ path, version, content })), docs });
  while (corpusCache.size > CORPUS_CACHE_SIZE) {
    const oldest = corpusCache.keys().next().value as string;
    corpusCache.delete(oldest);
  }
  return docs;
}

/** The docs of one file on its own, for the index. Not kept as a corpus, so the one that searches use stays. */
export function fileCorpus(path: string, content: string, version: string): RetrievalDoc[] {
  return docsOf([{ path, content, version }], new Date());
}

function docsOf(files: Snapshot["files"], now: Date): RetrievalDoc[] {
  const current = currentDocumentPaths(files);
  return Object.freeze(
    files.flatMap((f) => {
      const kind = entryKind(f.path);
      if (kind === "memory") return cachedDocs(f, now, () => fileDocs(f.path, f.content, f.version, now));
      // A part left over from an older or unfinished save is not searchable (see documents.ts).
      if (kind === "document") return current.has(f.path) ? cachedDocs(f, now, () => textDocs(f.path, f.content, f.version, "document")) : [];
      if (kind === "file") return cachedDocs(f, now, () => textDocs(f.path, f.content, f.version, "file"));
      return [];
    }),
  ) as RetrievalDoc[];
}

function fileDocs(path: string, content: string, version: string, now: Date): RetrievalDoc[] {
  const parsed = parseMemoryFile(content);
  const fm = parsed.frontmatter;
  const slug = slugOf(path);
  const shared = {
    path,
    version,
    fileName: fm.name || slug,
    aliases: Object.freeze([...fm.aliases]) as string[],
    description: fm.description,
    ...(fm.updated ? { updated: fm.updated } : {}),
  };
  const out: RetrievalDoc[] = [
    Object.freeze({
      ...shared,
      id: `${path}#${FILE_LINE_ID}`,
      line: 1,
      lineId: FILE_LINE_ID,
      text: fm.description || fm.name || slug,
      tag: null,
      stale: isFactStale({}, fm, path, now),
      fileLevel: true,
    }),
  ];

  const factsByLine = new Map(parsed.facts.map((f) => [f.line, f]));
  const usedIds = new UsedIds(parsed.facts.map((f) => f.id));
  const bodyLines = parsed.body.split("\n");
  // Same offset rule as v1, so line numbers agree with memory_read and the parser.
  const offset = content.split("\n").length - bodyLines.length;
  let inFence = false;
  let section: string | undefined;
  bodyLines.forEach((raw, i) => {
    if (FENCE.test(raw)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const h = HEADING.exec(raw);
    if (h) {
      section = h[2] || undefined;
      return;
    }
    const trimmed = raw.trim();
    if (!trimmed || HEADING_LIKE.test(trimmed)) return;
    const line = offset + i + 1;
    const fact = factsByLine.get(line);
    if (fact) {
      out.push(
        Object.freeze({
          ...shared,
          id: `${path}#${fact.id}`,
          line,
          lineId: fact.id,
          text: fact.text,
          tag: fact.tag,
          ...(fact.at ? { at: fact.at } : {}),
          ...(fact.key ? { key: fact.key } : {}),
          ...(fact.from ? { from: fact.from } : {}),
          ...(fact.until ? { until: fact.until } : {}),
          ...(fact.supersededBy ? { supersededBy: fact.supersededBy } : {}),
          ...(fact.section ? { section: fact.section } : {}),
          stale: isFactStale({ at: fact.at }, fm, path, now),
          fileLevel: false,
        }),
      );
      return;
    }
    const lineId = usedIds.unique(computeLineId(trimmed));
    out.push(
      Object.freeze({
        ...shared,
        id: `${path}#${lineId}`,
        line,
        lineId,
        text: trimmed,
        tag: null,
        ...(section ? { section } : {}),
        stale: isFactStale({}, fm, path, now),
        fileLevel: false,
      }),
    );
  });
  return out;
}

/** Longest passage built from consecutive document lines; a longer single line stays whole. */
export const PASSAGE_CHARS = 1000;

/**
 * Docs for a saved document file or a stored file's metadata. Their bodies are plain text, not facts,
 * so they are indexed as passages: runs of non-blank lines up to PASSAGE_CHARS, which keeps a
 * transcript's short turns together and gives the reranker and embedder enough context. Headings are
 * passages too, and set the section of what follows. A document index and a file's metadata also get
 * a file-level doc from the title and description; parts do not, so a long document is not found
 * once per part for its title alone. A split document's index body only lists its parts and is skipped.
 */
function textDocs(path: string, content: string, version: string, kind: "document" | "file"): RetrievalDoc[] {
  const { frontmatter: fm, body, bodyStartLine } = parseFrontmatterAndBody(content);
  const title = typeof fm.extra.title === "string" && fm.extra.title ? fm.extra.title : fm.name || slugOf(path);
  const shared = {
    path,
    version,
    fileName: title,
    aliases: Object.freeze([] as string[]) as string[],
    description: fm.description,
    ...(fm.updated ? { updated: fm.updated } : {}),
    tag: null,
    stale: false,
  };
  const out: RetrievalDoc[] = [];
  const where = kind === "document" ? parseDocumentPath(path) : null;
  const isIndex = kind === "file" || where?.part === 0;
  if (isIndex) {
    out.push(Object.freeze({ ...shared, id: `${path}#${FILE_LINE_ID}`, line: 1, lineId: FILE_LINE_ID, text: fm.description || title, fileLevel: true }));
  }
  const splitIndex = where?.part === 0 && typeof fm.extra.parts === "number" && fm.extra.parts > 0;
  if (splitIndex) return out;

  const used = new UsedIds([]);
  let section: string | undefined;
  let buf: string[] = [];
  let start = 0;
  const flush = (): void => {
    if (buf.length === 0) return;
    const text = buf.join(" ");
    const lineId = used.unique(computeLineId(text));
    out.push(Object.freeze({ ...shared, id: `${path}#${lineId}`, line: start, lineId, text, ...(section ? { section } : {}), fileLevel: false }));
    buf = [];
  };
  body.split("\n").forEach((raw, i) => {
    const trimmed = raw.trim();
    const line = bodyStartLine + i;
    if (!trimmed || FENCE.test(raw)) {
      flush();
      return;
    }
    const h = HEADING.exec(raw);
    if (h) {
      flush();
      section = h[2] || undefined;
    }
    const size = buf.reduce((n, l) => n + l.length + 1, 0);
    if (buf.length > 0 && size + trimmed.length > PASSAGE_CHARS) flush();
    if (buf.length === 0) start = line;
    buf.push(trimmed);
    if (h) flush();
  });
  flush();
  return out;
}

/** The ids of one file. A repeat gets the first free number, from 2 up; ids only come in, so the search goes on where it stopped. */
class UsedIds {
  private readonly used: Set<string>;
  private readonly next = new Map<string, number>();
  constructor(ids: string[]) {
    this.used = new Set(ids);
  }
  unique(id: string): string {
    let out = id;
    let n = this.next.get(id) ?? 2;
    for (; this.used.has(out); n++) out = `${id}-${n}`;
    this.next.set(id, n);
    this.used.add(out);
    return out;
  }
}

/**
 * Text for models that score a doc out of context (the reranker, and embedders that want to match
 * it): the file's name and section give a bare fact its subject, e.g.
 * "snoozly (History): Previously named Dozey.".
 */
export function passageText(doc: RetrievalDoc): string {
  if (doc.fileLevel) return doc.text === doc.fileName ? doc.text : `${doc.fileName}: ${doc.text}`;
  return `${doc.fileName}${doc.section ? ` (${doc.section})` : ""}: ${doc.text}`;
}

/** Descriptions are one sentence; a longer one is cut here so it cannot drown the fact it introduces. */
const MAX_CONTEXT_CHARS = 200;

/**
 * The file's description as context for one of its lines, or "" when there is none worth using. File-level docs
 * already are the description.
 */
export function contextOf(doc: RetrievalDoc): string {
  const d = doc.description.trim();
  return doc.fileLevel || d.length === 0 || d.startsWith("TODO") ? "" : d.slice(0, MAX_CONTEXT_CHARS);
}

/** The file's name with its project's folder name in front, unless the name already says it: "alpha > overview". */
export function placeOf(doc: RetrievalDoc): string {
  const project = projectNameOf(doc.path, doc.fileName);
  return project ? `${project} > ${doc.fileName}` : doc.fileName;
}

/**
 * passageText plus the project's folder name and the file's description, which often holds the everyday word a question uses ("the CTO",
 * "pharmacy") where the line has only a name. What the reranker reads (docs/retrieval-v3.md).
 */
export function describedPassageText(doc: RetrievalDoc): string {
  const context = contextOf(doc);
  if (!context) return passageText({ ...doc, fileName: placeOf(doc) });
  return `${placeOf(doc)}${doc.section ? ` > ${doc.section}` : ""} (${context}): ${doc.text}`;
}

/** Deterministic order for equal scores: path, then line, then id (plain code-unit comparison, same in every runtime). */
export function compareDocs(a: RetrievalDoc, b: RetrievalDoc): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  if (a.line !== b.line) return a.line - b.line;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}
