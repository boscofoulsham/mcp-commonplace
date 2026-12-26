// Long text documents (docs/memory-format.md, "Documents"): Google Doc exports, PDF text, call
// transcripts and web pages, kept as plain Markdown beside memory files. Runtime-agnostic.
//
// A document lives in docs/<slug>/ (or projects/<project>/docs/<slug>/). Text that fits in one file
// sits in index.md under its frontmatter. Longer text is split into part-001.md, part-002.md, ...
// and index.md lists the parts. Parts split at line breaks; a line too long for one part is cut at a
// character boundary and the part is marked `continues: true`, so joining the parts gives back the
// exact text that was saved.
//
// A save is one commit where the store supports it (MemoryStore.commitMany: GitHub, filesystem, in
// memory). For a store that writes one file per commit, every file of one save carries the same
// `snapshot` id and index.md is written last: a reader that finds a part from another snapshot knows a
// save is in progress (or stopped half-way) and says so instead of mixing versions.
import YAML from "yaml";
import { asString, parseFrontmatterAndBody } from "./format.ts";
import { documentFile, MAX_DOCUMENT_PARTS, parseDocumentPath } from "./paths.ts";
import { assertNoPrivateData, refuseFindings, scanWraps } from "./privacy.ts";
import { byteLength } from "./tool-kit.ts";
import { LIMITS, MemoryError, type Frontmatter, type PrivacyContext, type StoredFile } from "./types.ts";

export const SOURCE_TYPES = ["gdoc", "pdf", "transcript", "web", "other"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

/**
 * Largest document text, in UTF-8 bytes (about 16 parts). The GitHub mutation carries it all as base64 in
 * one request, and the privacy filter and chunker read every line: saving 1 MB took about 205 ms of CPU in
 * Node (README, Limits), over the Workers free plan's 10 ms but far inside the paid plan's 30 s. Longer
 * sources are better saved as several documents.
 */
export const MAX_DOCUMENT_BYTES = 1_000_000;
export const MAX_TITLE_CHARS = 200;
export const MAX_DESCRIPTION_CHARS = 500;
export const MAX_SOURCE_URL_CHARS = 2000;
/** Room kept free in every part for frontmatter values that vary (part numbers), in bytes. */
const PART_MARGIN = 64;

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Input checks
// ---------------------------------------------------------------------------

// Line-break look-alikes that PDF and DOCX exports produce (form feed between pages, Unicode line and
// paragraph separators, NEL, vertical tab). They become \n, because the rest of the server only
// treats \n as a line break and would otherwise see one long line.
const SOFT_BREAKS = /\r\n|\r|[\v\f\u0085\u2028\u2029]/g;
// Any other control character (tab is allowed) and lone surrogates cannot be stored as plain text.
// eslint-disable-next-line no-control-regex -- finding control characters is the point
const BAD_CHAR = /[\x00-\x08\x0e-\x1f\x7f-\x84\x86-\x9f]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

/** Normalises line breaks to \n and refuses control characters, with the line they are on. */
export function normaliseDocumentText(text: string): string {
  const out = text.replace(SOFT_BREAKS, "\n");
  const bad = BAD_CHAR.exec(out);
  if (bad) {
    const line = out.slice(0, bad.index).split("\n").length;
    const code = `U+${(bad[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
    throw new MemoryError("INVALID_FORMAT", `The text has ${code}, a control character, on line ${line}.`, {
      hint: "Remove control characters (tabs and line breaks are fine). If the text came from a PDF, re-extract it as plain UTF-8.",
      details: { line, char: code },
    });
  }
  return out;
}

/**
 * The copy of a document's text that the privacy filter reads. Ordinary writing uses a few characters the
 * filter's invisible-character rule refuses in memory files: the zero-width joiner inside emoji sequences
 * (a family emoji, a shrug with a gender sign), the zero-width non-joiner (Persian and Indic scripts) and
 * the left-to-right and right-to-left marks (Hebrew and Arabic). Only for the scan, they become spaces
 * (same length, so line numbers hold); a joiner anywhere else, the zero-width space, word joiners,
 * bidirectional overrides and isolates, and tag characters are still refused. The text is stored as sent.
 */
function privacyView(text: string): string {
  return text
    .replace(/(?<=\p{Extended_Pictographic}(?:[\u{1F3FB}-\u{1F3FF}]|\uFE0F)?)\u200D(?=\p{Extended_Pictographic})/gu, " ")
    .replace(/[\u200C\u200E\u200F]/g, " ");
}

/** Characters that show nothing and may sit inside a word: the joiners and marks privacyView allows, and the soft hyphen. */
const INVISIBLE_IN_WORDS = /[\u00AD\u200C\u200E\u200F]/g;

/**
 * The privacy filter for text that is not one fact per line (documents, a file's extracted text). Three passes:
 * every line as it reads, every line with the invisible characters taken out, and every line break with the lines
 * around it joined. The last covers only some categories, and only one break (scanWraps lists its limits). Throws
 * PRIVACY_REFUSED naming lines of `text`. Runs on the whole text, before it is cut into parts.
 */
export function assertDocumentPrivacy(text: string, ctx: PrivacyContext): void {
  const view = privacyView(text);
  assertNoPrivateData(view, ctx);
  const joined = text.search(INVISIBLE_IN_WORDS) < 0 ? view : privacyView(text.replace(INVISIBLE_IN_WORDS, ""));
  if (joined !== view) assertNoPrivateData(joined, ctx);
  refuseFindings(scanWraps(joined));
}

/** A one-line frontmatter value: trimmed, no line breaks or control characters, at most `max` characters. */
export function oneLine(value: string, field: string, max: number): string {
  const v = value.trim();
  if (v.length === 0) throw new MemoryError("INVALID_FORMAT", `${field} is empty.`, { hint: `Give a short ${field}.` });
  if (v.length > max) {
    throw new MemoryError("INVALID_FORMAT", `${field} is ${v.length} characters; the limit is ${max}.`, { hint: `Shorten the ${field}.` });
  }
  // eslint-disable-next-line no-control-regex -- finding control characters is the point
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(v) || BAD_CHAR.test(v)) {
    throw new MemoryError("INVALID_FORMAT", `${field} must be one line with no control characters.`, { hint: `Write the ${field} on one line.` });
  }
  return v;
}

/** An absolute URI with a scheme (https://..., or e.g. urn:... for a call with no link), no spaces. */
export function checkSourceUrl(value: string): string {
  const v = oneLine(value, "source_url", MAX_SOURCE_URL_CHARS);
  if (!/^[a-z][a-z0-9+.-]*:\S+$/i.test(v)) {
    throw new MemoryError("INVALID_FORMAT", "source_url must be an absolute URL or URI with no spaces.", {
      hint: 'Pass where the text came from, e.g. "https://docs.google.com/document/d/..." or, for a call with no link, "urn:call:2026-12-13-stackfix".',
    });
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*:[^/?#]*@/i.test(v)) {
    throw new MemoryError("INVALID_FORMAT", "source_url has a user name and password in it.", { hint: "Remove the part before the @ and pass the plain URL." });
  }
  return v;
}

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

export interface Chunk {
  text: string;
  /** The last line runs on into the next chunk: join without a line break. */
  continues: boolean;
}

/**
 * Splits text into chunks of at most `budget` UTF-8 bytes, at line breaks where possible. A line
 * longer than the budget is cut between characters (never inside a surrogate pair). Joining the
 * chunks with "\n", or "" after a chunk that continues, gives back `text` exactly.
 */
export function splitText(text: string, budget: number): Chunk[] {
  if (budget < 8) throw new Error("splitText: budget too small");
  const lines = text.split("\n");
  const chunks: Chunk[] = [];
  let cur: string[] = [];
  let curBytes = 0;
  const flush = (continues: boolean): void => {
    chunks.push({ text: cur.join("\n"), continues });
    cur = [];
    curBytes = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i] ?? "";
    let bytes = byteLength(line);
    const sep = cur.length > 0 ? 1 : 0;
    if (curBytes + sep + bytes <= budget) {
      cur.push(line);
      curBytes += sep + bytes;
      continue;
    }
    if (bytes <= budget) {
      // The line fits in a part of its own: start one.
      flush(false);
      cur.push(line);
      curBytes = bytes;
      continue;
    }
    // A line longer than a whole part: fill the rest of this part with its start, then whole parts.
    let room = budget - curBytes - sep;
    while (bytes > room) {
      const head = prefixWithin(line, Math.max(room, 0));
      if (head.length === 0) {
        flush(false);
      } else {
        cur.push(head);
        flush(true);
        line = line.slice(head.length);
        bytes = byteLength(line);
      }
      room = budget;
    }
    // The loop always ends with a flush, so the rest of the line starts a new part.
    cur.push(line);
    curBytes = bytes;
  }
  flush(false);
  return chunks;
}

/** The longest prefix of `line` within `budget` UTF-8 bytes that does not split a surrogate pair. */
function prefixWithin(line: string, budget: number): string {
  // encodeInto stops before a character that does not fit and reports how far it read. A prefix never needs more
  // than `budget` characters, so the rest of a very long line is not copied each time.
  return line.slice(0, new TextEncoder().encodeInto(line.slice(0, budget + 1), new Uint8Array(budget)).read);
}

/** Joins chunks back into the text they were split from. */
export function joinChunks(chunks: Chunk[]): string {
  return chunks.map((c, i) => c.text + (i < chunks.length - 1 && !c.continues ? "\n" : "")).join("");
}

// ---------------------------------------------------------------------------
// File layout
// ---------------------------------------------------------------------------

export interface DocumentFields {
  slug: string;
  title: string;
  description: string;
  sourceUrl: string;
  sourceType: SourceType;
  /** ISO 8601 timestamp. */
  capturedAt: string;
  /** Client label that saved it. */
  savedBy: string;
}

export interface BuiltFile {
  path: string;
  content: string;
}

export interface BuiltDocument {
  index: BuiltFile;
  /** Part files in order; empty when the text sits in index.md. */
  parts: BuiltFile[];
  bytes: number;
  sha256: string;
  snapshot: string;
}

function yamlBlock(obj: Record<string, unknown>): string {
  return `---\n${YAML.stringify(obj, { lineWidth: 0 })}---\n`;
}

function indexFrontmatter(f: DocumentFields, extra: { parts: number; bytes: number; sha256: string; snapshot: string }): Record<string, unknown> {
  return {
    name: f.slug,
    description: f.description,
    title: f.title,
    source_url: f.sourceUrl,
    source_type: f.sourceType,
    captured_at: f.capturedAt,
    updated: f.capturedAt.slice(0, 10),
    saved_by: f.savedBy,
    parts: extra.parts,
    bytes: extra.bytes,
    sha256: extra.sha256,
    snapshot: extra.snapshot,
  };
}

function partFrontmatter(f: DocumentFields, dir: string, part: number, parts: number, snapshot: string, continues: boolean): Record<string, unknown> {
  return {
    name: `${f.slug}-part-${String(part).padStart(3, "0")}`,
    description: `Part ${part} of ${parts} of "${f.title}"`,
    title: f.title,
    document: `${dir}/index.md`,
    part,
    parts,
    snapshot,
    ...(continues ? { continues: true } : {}),
  };
}

/** Throws TOO_LARGE past MAX_DOCUMENT_BYTES; returns the text's size in UTF-8 bytes. */
export function assertDocumentSize(text: string): number {
  const bytes = byteLength(text);
  if (bytes > MAX_DOCUMENT_BYTES) {
    throw new MemoryError("TOO_LARGE", `The text is ${bytes} bytes; one document holds at most ${MAX_DOCUMENT_BYTES}.`, {
      hint: "Save it as several documents (for example one per chapter or per call), or as a file with memory_request_upload.",
      details: { bytes, limit: MAX_DOCUMENT_BYTES },
    });
  }
  return bytes;
}

/**
 * Lays a document's text out as files: index.md alone when it fits, otherwise index.md plus parts.
 * Every file is at most LIMITS.maxFileBytes. Throws TOO_LARGE past MAX_DOCUMENT_BYTES or 999 parts.
 */
export async function buildDocument(dir: string, f: DocumentFields, text: string): Promise<BuiltDocument> {
  const bytes = assertDocumentSize(text);
  const sha256 = await sha256Hex(text);
  const snapshot = `${f.capturedAt.replace(/[^0-9]/g, "").slice(0, 14)}-${sha256.slice(0, 12)}`;
  const indexPath = documentFile(dir, 0);

  const inlineHead = yamlBlock(indexFrontmatter(f, { parts: 0, bytes, sha256, snapshot }));
  if (byteLength(inlineHead) + bytes <= LIMITS.maxFileBytes) {
    return { index: { path: indexPath, content: inlineHead + text }, parts: [], bytes, sha256, snapshot };
  }

  // Budget for every part: the file limit less the largest header any part can have.
  const worstHead = yamlBlock(partFrontmatter(f, dir, MAX_DOCUMENT_PARTS, MAX_DOCUMENT_PARTS, snapshot, true));
  const budget = LIMITS.maxFileBytes - byteLength(worstHead) - PART_MARGIN;
  const chunks = splitText(text, budget);
  if (chunks.length > MAX_DOCUMENT_PARTS) {
    throw new MemoryError("TOO_LARGE", `The text needs ${chunks.length} parts; the limit is ${MAX_DOCUMENT_PARTS}.`, {
      hint: "Save it as several documents.",
    });
  }
  const parts = chunks.map((c, i) => ({
    path: documentFile(dir, i + 1),
    content: yamlBlock(partFrontmatter(f, dir, i + 1, chunks.length, snapshot, c.continues)) + c.text,
  }));
  const list = parts.map((p) => `- ${p.path.split("/").pop()}`).join("\n");
  const indexBody = `# ${f.title}\n\nThe text is stored in ${parts.length} parts. Read it with memory_read_document.\n\n${list}\n`;
  const index = { path: indexPath, content: yamlBlock(indexFrontmatter(f, { parts: parts.length, bytes, sha256, snapshot })) + indexBody };
  return { index, parts, bytes, sha256, snapshot };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface DocumentMeta {
  /** index.md path. */
  path: string;
  dir: string;
  slug: string;
  project?: string;
  version: string;
  title: string;
  description: string;
  sourceUrl: string;
  sourceType: string;
  capturedAt: string;
  /** Part files; 0 when the text sits in index.md. */
  parts: number;
  bytes: number;
  sha256: string;
  snapshot: string;
  updated?: string;
}

function int(v: unknown): number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0;
}

/** Reads an index.md's metadata. Tolerant: missing fields come back empty or 0. */
export function readDocumentMeta(file: StoredFile): DocumentMeta | null {
  const where = parseDocumentPath(file.path);
  if (!where || where.part !== 0) return null;
  const { frontmatter: fm } = parseFrontmatterAndBody(file.content);
  return metaFrom(file, where.dir, where.slug, where.project, fm);
}

function metaFrom(file: StoredFile, dir: string, slug: string, project: string | undefined, fm: Frontmatter): DocumentMeta {
  const x = fm.extra;
  return {
    path: file.path,
    dir,
    slug,
    ...(project ? { project } : {}),
    version: file.version,
    title: asString(x.title) || fm.name || slug,
    description: fm.description,
    sourceUrl: asString(x.source_url),
    sourceType: asString(x.source_type),
    capturedAt: asString(x.captured_at),
    parts: Math.min(int(x.parts), MAX_DOCUMENT_PARTS),
    bytes: int(x.bytes),
    sha256: asString(x.sha256),
    snapshot: asString(x.snapshot),
    ...(fm.updated ? { updated: fm.updated } : {}),
  };
}

/** The text a document file holds (index.md when inline, or one part), and whether it runs on into the next part. */
export function documentBody(file: StoredFile): { text: string; bodyStartLine: number; snapshot: string; continues: boolean; part: number } {
  const { frontmatter, body, bodyStartLine } = parseFrontmatterAndBody(file.content);
  return {
    text: body,
    bodyStartLine,
    snapshot: asString(frontmatter.extra.snapshot),
    continues: frontmatter.extra.continues === true,
    part: int(frontmatter.extra.part),
  };
}

/** Every document's index metadata in a snapshot's files. */
export function listDocuments(files: StoredFile[]): DocumentMeta[] {
  const out: DocumentMeta[] = [];
  for (const f of files) {
    const meta = readDocumentMeta(f);
    if (meta) out.push(meta);
  }
  return out;
}

/** Part files that belong to the current save of their document, by path; used to keep stale parts out of search. */
export function currentDocumentPaths(files: StoredFile[]): Set<string> {
  const snapshots = new Map<string, { snapshot: string; parts: number }>();
  for (const m of listDocuments(files)) snapshots.set(m.dir, { snapshot: m.snapshot, parts: m.parts });
  const current = new Set<string>();
  for (const f of files) {
    const where = parseDocumentPath(f.path);
    if (!where) continue;
    if (where.part === 0) {
      current.add(f.path);
      continue;
    }
    const idx = snapshots.get(where.dir);
    // A part with no index in the snapshot is left in: the snapshot may be partial (a single-file reindex).
    if (!idx) {
      current.add(f.path);
      continue;
    }
    if (where.part <= idx.parts && documentBody(f).snapshot === idx.snapshot) current.add(f.path);
  }
  return current;
}
