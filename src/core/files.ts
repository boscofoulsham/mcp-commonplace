// Binary files (docs/memory-format.md, "Files"): PDFs, images and Office documents. The bytes live in
// a blob store (Cloudflare R2); Git keeps a metadata file, files/<slug>.md, with the size, SHA-256,
// storage key and any text the agent extracted. Runtime-agnostic: Web Crypto only.
//
// Agents cannot pass megabytes of base64 through a tool call, so bytes move over HTTP with
// short-lived signed URLs. A URL carries a token: base64url JSON claims plus an HMAC-SHA256 over
// them, keyed by the server's FILE_URL_SECRET. The claims fix the operation (put or get), the one
// storage key, the size, MIME type and SHA-256 for an upload, the expiry, and the numeric GitHub id
// of the user who asked for it. The Worker re-checks that id against ALLOWED_GITHUB_IDS on every
// use, so removing someone cuts off their URLs at once, and the bucket itself is never public.
import YAML from "yaml";
import { asString, parseFrontmatterAndBody } from "./format.ts";
import { fileMetaPath, isSlug, parseFileMetaPath } from "./paths.ts";
import { LIMITS, MemoryError, type StoredFile } from "./types.ts";

/** Largest file, in bytes. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** How long an upload URL accepts bytes. */
export const UPLOAD_URL_TTL_SECONDS = 15 * 60;
/** How long after the upload URL expires memory_complete_upload still accepts it (to fix a refused description, say). */
export const COMPLETE_GRACE_SECONDS = 60 * 60;
/** How long a download URL works. */
export const DOWNLOAD_URL_TTL_SECONDS = 10 * 60;
export const MIN_URL_SECRET_CHARS = 32;

/**
 * Types the server accepts, with the extension used for download names. Formats a browser would
 * run (HTML, SVG, JavaScript) are left out on purpose; downloads are attachments either way.
 */
export const ALLOWED_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/msword": "doc",
  "text/plain": "txt",
  "text/csv": "csv",
  "text/markdown": "md",
});

/** "image/PNG; charset=x" -> "image/png". */
export function baseMime(value: string | null | undefined): string {
  return (value ?? "").split(";")[0]!.trim().toLowerCase();
}

export function checkMime(value: string): string {
  const mime = baseMime(value);
  if (!Object.hasOwn(ALLOWED_MIME_TYPES, mime)) {
    throw new MemoryError("INVALID_FORMAT", `Files of type "${mime.replace(/[^\x20-\x7e]/g, "?").slice(0, 100)}" are not accepted.`, {
      hint: `Accepted types: ${Object.keys(ALLOWED_MIME_TYPES).join(", ")}.`,
      details: { accepted: Object.keys(ALLOWED_MIME_TYPES) },
    });
  }
  return mime;
}

export function checkSha256(value: string): string {
  const v = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(v)) {
    throw new MemoryError("INVALID_FORMAT", "sha256 must be 64 hexadecimal characters.", {
      hint: "Compute it with `sha256sum <file>` (Linux) or `shasum -a 256 <file>` (macOS) and pass the first field.",
    });
  }
  return v;
}

// ---------------------------------------------------------------------------
// Signed URL tokens
// ---------------------------------------------------------------------------

export interface UploadClaims {
  v: 1;
  op: "put";
  /** Storage key the URL may write, and nothing else. */
  key: string;
  /** Numeric GitHub id of the user the URL was made for. */
  gid: string;
  /** Expiry, Unix seconds. */
  exp: number;
  size: number;
  mime: string;
  sha256: string;
  slug: string;
  /** True when the slug came from the file name: completion may then take the next free one if it was taken meanwhile. */
  auto?: boolean;
  project?: string;
  filename: string;
}

export interface DownloadClaims {
  v: 1;
  op: "get";
  key: string;
  gid: string;
  exp: number;
  mime: string;
  filename: string;
}

export type Claims = UploadClaims | DownloadClaims;

const encoder = new TextEncoder();
const SIGNING_CONTEXT = "mcp-commonplace/files/v1\n";

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function hmac(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(SIGNING_CONTEXT + message)));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export async function signToken(secret: string, claims: Claims): Promise<string> {
  const body = b64url(encoder.encode(JSON.stringify(claims)));
  return `${body}.${b64url(await hmac(secret, body))}`;
}

export type TokenProblem = "malformed" | "bad_signature" | "wrong_operation" | "expired";

/**
 * Checks a token's signature, operation and expiry. `graceSeconds` extends the expiry (for
 * memory_complete_upload). Returns the claims or the reason it was refused; never throws.
 */
export async function verifyToken<O extends Claims["op"]>(
  secret: string,
  token: string,
  op: O,
  nowSeconds: number,
  graceSeconds = 0,
): Promise<{ ok: true; claims: Extract<Claims, { op: O }> } | { ok: false; problem: TokenProblem }> {
  if (typeof token !== "string" || token.length > 4096) return { ok: false, problem: "malformed" };
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return { ok: false, problem: "malformed" };
  const given = fromB64url(sig);
  // Only the canonical spelling: base64url's last character has spare bits, and a token should have one form.
  if (!given || b64url(given) !== sig) return { ok: false, problem: "malformed" };
  if (!sameBytes(given, await hmac(secret, body))) return { ok: false, problem: "bad_signature" };
  let claims: Claims;
  try {
    const raw = fromB64url(body);
    if (!raw) return { ok: false, problem: "malformed" };
    claims = JSON.parse(new TextDecoder().decode(raw)) as Claims;
  } catch {
    return { ok: false, problem: "malformed" };
  }
  if (claims?.v !== 1 || typeof claims.key !== "string" || typeof claims.gid !== "string" || typeof claims.exp !== "number") {
    return { ok: false, problem: "malformed" };
  }
  if (claims.op !== op) return { ok: false, problem: "wrong_operation" };
  if (nowSeconds >= claims.exp + graceSeconds) return { ok: false, problem: "expired" };
  return { ok: true, claims: claims as Extract<Claims, { op: O }> };
}

/** A fresh storage key next to the metadata path, e.g. "files/board-deck/9f2c...". */
export function blobKey(slug: string, project: string | undefined): string {
  const nonce = new Uint8Array(16);
  crypto.getRandomValues(nonce);
  const hex = [...nonce].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${fileMetaPath(slug, project).slice(0, -3)}/${hex}`;
}

/**
 * A file name safe for a Content-Disposition header (plain ASCII, no quotes or path separators) whose extension
 * always comes from the MIME type, so "notes.html" stored as text/plain downloads as "notes.txt".
 */
export function safeFilename(name: string, mime: string): string {
  const ext = ALLOWED_MIME_TYPES[mime] ?? "bin";
  const stem = name.replace(/\.[A-Za-z0-9]{1,8}$/, "");
  const base = stem.replace(/[^A-Za-z0-9._ -]+/g, "_").replace(/\.{2,}/g, ".").replace(/^[.\s]+/, "").replace(/[.\s]+$/, "").slice(0, 100).trim();
  return `${base || "file"}.${ext}`;
}

/** Marker stored beside a deleted file's key, so its upload URL cannot store it again while still valid. */
export function tombstoneKey(key: string): string {
  return `${key}.deleted`;
}

/**
 * True when `key` has the shape of a storage key this server makes (blobKey) for a file in that project:
 * "files/<slug>/" (or the project's files folder) and 32 hex characters. The slug in the key is the one asked for
 * at upload; the metadata file may sit under the next free slug if that one was taken meanwhile.
 */
export function isFileKey(key: string, project: string | undefined): boolean {
  const root = fileMetaPath("x", project).slice(0, -"x.md".length);
  if (!key.startsWith(root)) return false;
  const [slug, nonce, extra] = key.slice(root.length).split("/");
  return extra === undefined && slug !== undefined && isSlug(slug) && nonce !== undefined && /^[0-9a-f]{32}$/.test(nonce);
}

// ---------------------------------------------------------------------------
// Metadata files
// ---------------------------------------------------------------------------

export type PrivacyScan = "extracted_text" | "none";

export interface FileFields {
  slug: string;
  title: string;
  description: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  key: string;
  source?: string;
  capturedAt: string;
  savedBy: string;
}

export interface FileMeta extends Omit<FileFields, "savedBy"> {
  path: string;
  project?: string;
  version: string;
  privacyScan: PrivacyScan;
  extractedText: string;
  savedBy: string;
}

export const UNSCANNED_NOTE =
  "Not privacy-scanned: no text was extracted, and the server cannot read inside images, scans or other binary files. Check the file yourself before sharing it.";
export const BYTES_UNSCANNED_NOTE =
  "The privacy filter checked the extracted text only, not the file's bytes.";

/** Metadata file content. The body is the extracted text (empty when none was given). */
export function buildFileMeta(f: FileFields, extractedText: string): string {
  const fm: Record<string, unknown> = {
    name: f.slug,
    description: f.description,
    title: f.title,
    filename: f.filename,
    mime_type: f.mime,
    size: f.size,
    sha256: f.sha256,
    r2_key: f.key,
    ...(f.source ? { source: f.source } : {}),
    captured_at: f.capturedAt,
    updated: f.capturedAt.slice(0, 10),
    saved_by: f.savedBy,
    privacy_scan: extractedText.trim() ? "extracted_text" : "none",
  };
  return `---\n${YAML.stringify(fm, { lineWidth: 0 })}---\n${extractedText}`;
}

/** Most bytes of extracted text a metadata file can hold, leaving room for the frontmatter. */
export const MAX_EXTRACTED_TEXT_BYTES = LIMITS.maxFileBytes - 4096;

export function readFileMeta(file: StoredFile): FileMeta | null {
  const where = parseFileMetaPath(file.path);
  if (!where) return null;
  const { frontmatter: fm, body } = parseFrontmatterAndBody(file.content);
  const x = fm.extra;
  return {
    path: file.path,
    ...(where.project ? { project: where.project } : {}),
    version: file.version,
    slug: where.slug,
    title: asString(x.title) || fm.name || where.slug,
    description: fm.description,
    filename: asString(x.filename),
    mime: asString(x.mime_type),
    size: typeof x.size === "number" ? x.size : 0,
    sha256: asString(x.sha256),
    key: asString(x.r2_key),
    ...(asString(x.source) ? { source: asString(x.source) } : {}),
    capturedAt: asString(x.captured_at),
    savedBy: asString(x.saved_by),
    privacyScan: x.privacy_scan === "extracted_text" ? "extracted_text" : "none",
    extractedText: body,
  };
}

export function listFiles(files: StoredFile[]): FileMeta[] {
  const out: FileMeta[] = [];
  for (const f of files) {
    const meta = readFileMeta(f);
    if (meta) out.push(meta);
  }
  return out;
}
