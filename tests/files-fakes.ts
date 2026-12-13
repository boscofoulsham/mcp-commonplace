// Test helpers for file storage: tool deps over the in-memory blob store, and an upload through the
// real HTTP handler, as an agent's curl would do it. Synthetic values only.
import { sha256Hex } from "../src/core/documents.ts";
import type { FileDeps } from "../src/core/types.ts";
import { InMemoryBlobStore } from "../src/store/blobs-memory.ts";
import { handleFileRequest, type FileRouteDeps } from "../src/worker/files.ts";

/** A made-up signing key for tests (not a real secret). */
export const TEST_URL_SECRET = ["test", "only", "url", "signing", "key", "0123456789"].join("-");
export const TEST_ORIGIN = "https://mcp-commonplace.example.workers.dev";
export const TEST_PRINCIPAL = "1001";

export function testFileDeps(blobs = new InMemoryBlobStore(), principal = TEST_PRINCIPAL): FileDeps & { blobs: InMemoryBlobStore } {
  return { blobs, urlSecret: TEST_URL_SECRET, baseUrl: TEST_ORIGIN, principal };
}

export function routeDeps(deps: FileDeps, opts: { allowed?: string[]; now?: () => number } = {}): FileRouteDeps {
  return {
    blobs: deps.blobs,
    urlSecret: deps.urlSecret,
    allowedGithubIds: new Set(opts.allowed ?? [TEST_PRINCIPAL]),
    ...(opts.now ? { now: opts.now } : {}),
  };
}

/** PUTs bytes to an upload URL through the real handler. */
export async function putBytes(
  deps: FileDeps,
  url: string,
  bytes: Uint8Array,
  mime: string,
  opts: { allowed?: string[]; now?: () => number; headers?: Record<string, string> } = {},
): Promise<Response> {
  const req = new Request(url, {
    method: "PUT",
    body: bytes,
    headers: { "Content-Type": mime, "Content-Length": String(bytes.length), ...opts.headers },
  });
  return handleFileRequest(req, routeDeps(deps, opts));
}

export async function fileArgs(name: string, bytes: Uint8Array, mime: string): Promise<{ filename: string; mime_type: string; size: number; sha256: string }> {
  return { filename: name, mime_type: mime, size: bytes.length, sha256: await sha256Hex(bytes) };
}

/** A small fake PNG: the signature and some bytes. */
export function fakePng(n = 64): Uint8Array {
  const out = new Uint8Array(n);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (let i = 8; i < n; i++) out[i] = (i * 37) % 256;
  return out;
}
