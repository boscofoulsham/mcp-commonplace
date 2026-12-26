// Retrieval corpus (DESIGN 7.4): a snapshot turned into RetrievalDocs, one per searchable body line
// plus one file-level doc per memory file. Built once per snapshot and day, then cached, so a
// request spends its CPU on scoring rather than on YAML parsing.
import { computeLineId, parseMemoryFile } from "../format.ts";
import { isMemoryPath, slugOf } from "../paths.ts";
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

/** How many snapshots (per day) keep a built corpus. Small: the Worker usually serves one head. */
const CORPUS_CACHE_SIZE = 4;

interface CacheEntry {
  fingerprint: string;
  docs: RetrievalDoc[];
}

/** Insertion-ordered, so the first key is the least recently used. */
const corpusCache = new Map<string, CacheEntry>();

/**
 * Content fingerprint of a snapshot: two 32-bit multiplicative hash lanes over every path, version
 * and content. A real store's head already identifies its content (a commit oid, or a hash of blob
 * SHAs), but fixtures and hand-built snapshots often reuse a head such as "h"; checking the content
 * as well means a reused head can never serve another snapshot's corpus. Linear and far cheaper than
 * parsing.
 */
function fingerprint(snapshot: Snapshot): string {
  let h1 = 0x9e3779b9 ^ snapshot.files.length;
  let h2 = 0x85ebca6b;
  const feed = (s: string): void => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x9e3779b1);
      h2 = Math.imul(h2 ^ c, 0x5bd1e995);
    }
    // A separator outside the UTF-16 range, so "ab"+"c" and "a"+"bc" hash differently.
    h1 = Math.imul(h1 ^ 0x10000, 0x9e3779b1);
    h2 = Math.imul(h2 ^ 0x10000, 0x5bd1e995);
  };
  for (const f of snapshot.files) {
    feed(f.path);
    feed(f.version);
    feed(f.content);
  }
  return `${(h1 >>> 0).toString(16)}${(h2 >>> 0).toString(16)}`;
}

/**
 * One RetrievalDoc per searchable body line and one file-level doc per memory file.
 *
 * Searchable lines are the ones v1 searchSnapshot scores, minus fenced code: fact lines (tagged or
 * untagged bullets) and plain paragraph lines; headings, blank lines, fence markers and lines inside
 * fences are skipped. Historical and superseded lines are included: filterCorpus decides per query.
 * Non-memory paths (eval logs, stray files) are skipped.
 *
 * Fact docs use the parser's stable id (explicit id: wins). Plain lines use computeLineId over the
 * trimmed line; a repeat within the file gets "-2", "-3" like repeated fact ids.
 *
 * Cached per head and UTC day (staleness depends on the day) and checked against a content
 * fingerprint. The returned array and its docs are frozen because they are shared between callers,
 * and the lexical index is cached against the array's identity.
 */
export function buildCorpus(snapshot: Snapshot, now: Date): RetrievalDoc[] {
  const key = `${snapshot.head}\u0000${isoDay(now)}`;
  const fp = fingerprint(snapshot);
  const hit = corpusCache.get(key);
  if (hit && hit.fingerprint === fp) {
    corpusCache.delete(key);
    corpusCache.set(key, hit);
    return hit.docs;
  }
  const docs = Object.freeze(snapshot.files.flatMap((f) => (isMemoryPath(f.path) ? fileDocs(f.path, f.content, f.version, now) : []))) as RetrievalDoc[];
  corpusCache.delete(key);
  corpusCache.set(key, { fingerprint: fp, docs });
  while (corpusCache.size > CORPUS_CACHE_SIZE) {
    const oldest = corpusCache.keys().next().value as string;
    corpusCache.delete(oldest);
  }
  return docs;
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
  const usedIds = new Set(parsed.facts.map((f) => f.id));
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
    const lineId = uniqueId(computeLineId(trimmed), usedIds);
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

function uniqueId(id: string, used: Set<string>): string {
  let out = id;
  for (let n = 2; used.has(out); n++) out = `${id}-${n}`;
  used.add(out);
  return out;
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

/**
 * passageText plus the file's description, which often holds the everyday word a question uses ("the CTO",
 * "pharmacy") where the line has only a name. What the reranker reads (docs/retrieval-v3.md).
 */
export function describedPassageText(doc: RetrievalDoc): string {
  const context = contextOf(doc);
  if (!context) return passageText(doc);
  return `${doc.fileName}${doc.section ? ` > ${doc.section}` : ""} (${context}): ${doc.text}`;
}

/** Deterministic order for equal scores: path, then line, then id (plain code-unit comparison, same in every runtime). */
export function compareDocs(a: RetrievalDoc, b: RetrievalDoc): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  if (a.line !== b.line) return a.line - b.line;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}
