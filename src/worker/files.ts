// HTTP side of file storage: PUT /files/upload/<token> and GET /files/download/<token>
// (docs/architecture.md, "Files"). The tools hand out these URLs; agents use them with curl.
//
// Decisions:
// - The URL itself is the credential (a short-lived capability), because an agent's shell has no
//   OAuth token. Each token is signed with FILE_URL_SECRET and names one storage key, one operation,
//   an expiry and the GitHub id it was made for; that id must still be in ALLOWED_GITHUB_IDS when
//   the URL is used. Nothing else in the bucket is reachable, and the bucket has no public access.
// - An upload must match the requested size and MIME type exactly, and R2 checks the SHA-256 as it
//   stores the bytes; the Worker hashes them first too. A key that already holds bytes is refused, and so
//   is the key of a deleted file (a marker is left beside it, checked again after the write and on
//   download), so a leaked upload URL cannot replace or bring back a stored file. One upload per key is
//   received at a time in an isolate; across isolates two racing PUTs can only write the same bytes.
// - Downloads are always attachments, with nosniff and a sandboxing CSP, so a stored file never runs
//   as a page on the Worker's origin.
import { ALLOWED_MIME_TYPES, baseMime, MAX_FILE_BYTES, MIN_URL_SECRET_CHARS, tombstoneKey, verifyToken, type TokenProblem, type UploadClaims } from "../core/files.ts";
import { sha256Hex } from "../core/documents.ts";
import { MemoryError, type BlobInfo, type BlobStore, type FileDeps } from "../core/types.ts";
import { R2BlobStore, type R2Like } from "../store/r2.ts";

export const FILES_PREFIX = "/files/";

export interface FileRouteDeps {
  blobs: BlobStore;
  urlSecret: string;
  allowedGithubIds: ReadonlySet<string>;
  /** Milliseconds; injectable for tests. */
  now?: () => number;
}

const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };

function json(status: number, error: string, message: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({ error, message, ...extra }, { status, headers: NO_STORE });
}

const REFUSALS: Record<TokenProblem, [number, string]> = {
  malformed: [404, "This is not a valid file URL."],
  bad_signature: [403, "This file URL was not issued by this server."],
  wrong_operation: [403, "This URL is for another operation."],
  expired: [403, "This file URL has expired. Ask the memory server for a new one."],
};

/**
 * File storage settings from the Worker's environment, for one caller. Returns the tool
 * dependencies, a problem to report when storage is half set up, or neither when it is off.
 */
export function fileDepsFromEnv(env: Pick<Env, "FILES" | "FILE_URL_SECRET">, resource: string, principal: string): { files?: FileDeps; problem?: string } {
  const routes = fileRouteSettings(env);
  if ("off" in routes) return {};
  if ("problem" in routes) return { problem: routes.problem };
  return { files: { blobs: routes.blobs, urlSecret: routes.urlSecret, baseUrl: new URL(resource).origin, principal } };
}

function fileRouteSettings(env: Pick<Env, "FILES" | "FILE_URL_SECRET">): { off: true } | { problem: string } | { blobs: BlobStore; urlSecret: string } {
  if (!env.FILES) return { off: true };
  const secret = typeof env.FILE_URL_SECRET === "string" ? env.FILE_URL_SECRET.trim() : "";
  if (secret.length < MIN_URL_SECRET_CHARS) {
    return { problem: `The FILES bucket is bound but the FILE_URL_SECRET secret is missing or shorter than ${MIN_URL_SECRET_CHARS} characters.` };
  }
  if (/[<>]/.test(secret) || new Set(secret).size < 10) {
    return { problem: "FILE_URL_SECRET looks like a placeholder or is not random; set it from `openssl rand -base64 48`." };
  }
  return { blobs: new R2BlobStore(env.FILES as unknown as R2Like), urlSecret: secret };
}

/** Route deps from the environment, or null when file storage is not fully set up. */
export function fileRouteDepsFromEnv(env: Pick<Env, "FILES" | "FILE_URL_SECRET">, allowedGithubIds: ReadonlySet<string>): FileRouteDeps | null {
  const s = fileRouteSettings(env);
  return "blobs" in s ? { blobs: s.blobs, urlSecret: s.urlSecret, allowedGithubIds } : null;
}

/**
 * Reads exactly `size` bytes of the body into one buffer of that size, refusing more; null when the body is
 * longer or shorter. One buffer and no copy keeps the peak at the file's size; uploadsInFlight stops one URL
 * from being used for several uploads at once in an isolate.
 */
async function readExactly(body: ReadableStream<Uint8Array> | null, size: number): Promise<Uint8Array | null> {
  if (!body) return size === 0 ? new Uint8Array() : null;
  const out = new Uint8Array(size);
  let at = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.length > size) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    out.set(value, at);
    at += value.length;
  }
  return at === size ? out : null;
}

/** Storage keys with an upload being received in this isolate, and the size of each one's buffer. */
const uploadsInFlight = new Map<string, number>();
/**
 * Most bytes those buffers may take together. An isolate has 128 MB for every request it is serving, and running out
 * ends them all, including memory tool calls; this is room for two of the largest files.
 */
const MAX_BYTES_IN_FLIGHT = 2 * MAX_FILE_BYTES;

function storageFailed(err: unknown): Response {
  console.error(`file storage failed (${err instanceof Error ? err.name : typeof err})`);
  return json(502, "storage_error", "File storage failed; try again shortly.");
}

/** The operation and token in the URL, or null for any other path. */
function fileRoute(request: Request): { action: "upload" | "download"; token: string } | null {
  const url = new URL(request.url);
  const match = /^\/files\/(upload|download)\/([A-Za-z0-9_.-]{1,4096})$/.exec(url.pathname);
  return match && url.search === "" ? { action: match[1] as "upload" | "download", token: match[2] as string } : null;
}

const clock = (deps: FileRouteDeps): number => Math.floor((deps.now ?? Date.now)() / 1000);

/** Everything about a PUT that its URL and headers decide: the claims of a good signed URL, or the refusal. */
export async function checkUpload(request: Request, deps: FileRouteDeps): Promise<Response | UploadClaims> {
  const route = fileRoute(request);
  if (!route) return json(404, "not_found", "Not found.");
  if (route.action !== "upload") return json(405, "method_not_allowed", "Download with GET.");
  const checked = await verifyToken(deps.urlSecret, route.token, "put", clock(deps));
  if (!checked.ok) {
    const [status, message] = REFUSALS[checked.problem];
    return json(status, "refused", message);
  }
  const c = checked.claims;
  if (!deps.allowedGithubIds.has(c.gid)) return json(403, "forbidden", "This GitHub account is not allowed on this server.");
  if (baseMime(request.headers.get("content-type")) !== c.mime || !Object.hasOwn(ALLOWED_MIME_TYPES, c.mime)) {
    return json(415, "wrong_content_type", `Send the file with Content-Type: ${c.mime}, as requested.`);
  }
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader !== null && lengthHeader.trim() !== String(c.size)) {
    return json(413, "wrong_size", `This URL accepts exactly ${c.size} bytes; the request says ${lengthHeader.trim().slice(0, 20)}.`);
  }
  return c;
}

/** Handles a request under /files/. Callers route only that prefix here. */
export async function handleFileRequest(request: Request, deps: FileRouteDeps): Promise<Response> {
  const route = fileRoute(request);
  if (!route) return json(404, "not_found", "Not found.");
  const { action, token } = route;

  if (action === "upload") {
    if (request.method !== "PUT") return json(405, "method_not_allowed", "Upload with PUT.", {});
    const c = await checkUpload(request, deps);
    if (c instanceof Response) return c;
    if (uploadsInFlight.has(c.key)) return json(409, "upload_in_progress", "This upload URL is already receiving a file.");
    const held = [...uploadsInFlight.values()].reduce((a, b) => a + b, 0);
    if (held + c.size > MAX_BYTES_IN_FLIGHT) {
      const busy = json(503, "busy", "Other uploads are in progress; send this one again in a few seconds.");
      busy.headers.set("Retry-After", "5");
      return busy;
    }
    uploadsInFlight.set(c.key, c.size);
    try {
      try {
        if (await deps.blobs.head(c.key)) return json(409, "already_uploaded", "This upload URL has already been used. Call memory_complete_upload, or request a new upload.");
        if (await deps.blobs.head(tombstoneKey(c.key))) return json(410, "deleted", "The file this URL stored has been deleted; request a new upload.");
      } catch (err) {
        return storageFailed(err);
      }
      const bytes = await readExactly(request.body, c.size);
      if (!bytes) return json(413, "wrong_size", `This URL accepts exactly ${c.size} bytes.`);
      // The Worker hashes the bytes itself before storing them; R2 checks the same SHA-256 again as it stores them.
      if ((await sha256Hex(bytes)) !== c.sha256) {
        return json(422, "sha256_mismatch", "The bytes do not match the SHA-256 given when the upload was requested; nothing was stored.");
      }
      try {
        await deps.blobs.put(c.key, bytes, { contentType: c.mime, sha256: c.sha256, metadata: { sha256: c.sha256, uploader: c.gid } });
        // A delete that ran while these bytes arrived left its marker: undo the write.
        if (await deps.blobs.head(tombstoneKey(c.key))) {
          await deps.blobs.delete(c.key);
          return json(410, "deleted", "The file this URL stored has been deleted; request a new upload.");
        }
      } catch (err) {
        if (err instanceof MemoryError && err.code === "INVALID_FORMAT") {
          return json(422, "sha256_mismatch", "The bytes do not match the SHA-256 given when the upload was requested; nothing was stored.");
        }
        return storageFailed(err);
      }
    } finally {
      uploadsInFlight.delete(c.key);
    }
    return Response.json(
      { ok: true, size: c.size, sha256: c.sha256, next: "Call memory_complete_upload with the upload_id and a description." },
      { status: 201, headers: NO_STORE },
    );
  }

  if (request.method !== "GET" && request.method !== "HEAD") return json(405, "method_not_allowed", "Download with GET.");
  const checked = await verifyToken(deps.urlSecret, token, "get", clock(deps));
  if (!checked.ok) {
    const [status, message] = REFUSALS[checked.problem];
    return json(status, "refused", message);
  }
  const c = checked.claims;
  if (!deps.allowedGithubIds.has(c.gid)) return json(403, "forbidden", "This GitHub account is not allowed on this server.");
  let got: { info: BlobInfo; body: ReadableStream<Uint8Array> | null } | null = null;
  try {
    // A deleted file is gone even if a racing upload briefly put its bytes back.
    if (!(await deps.blobs.head(tombstoneKey(c.key)))) {
      if (request.method === "GET") got = await deps.blobs.get(c.key);
      else {
        const info = await deps.blobs.head(c.key);
        got = info && { info, body: null };
      }
    }
  } catch (err) {
    return storageFailed(err);
  }
  if (!got) return json(404, "not_found", "The file is no longer stored.");
  const name = c.filename.replace(/[^A-Za-z0-9._ -]/g, "_");
  const headers = {
    ...NO_STORE,
    "Cache-Control": "private, no-store",
    "Content-Type": Object.hasOwn(ALLOWED_MIME_TYPES, c.mime) ? c.mime : "application/octet-stream",
    "Content-Length": String(got.info.size),
    "Content-Disposition": `attachment; filename="${name}"`,
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
  return new Response(got.body, { status: 200, headers });
}
