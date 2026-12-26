// Signed URL tokens, MIME checks and metadata files (src/core/files.ts), and the R2 adapter
// (src/store/r2.ts) over a fake bucket. Synthetic values only.
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/core/documents.ts";
import {
  blobKey,
  buildFileMeta,
  isFileKey,
  checkMime,
  checkSha256,
  readFileMeta,
  safeFilename,
  signToken,
  verifyToken,
  type DownloadClaims,
  type UploadClaims,
} from "../src/core/files.ts";
import { MemoryError } from "../src/core/types.ts";
import { R2BlobStore, type R2Like, type R2ObjectLike } from "../src/store/r2.ts";
import { TEST_URL_SECRET } from "./files-fakes.ts";

const NOW = 1_800_000_000;
const UPLOAD: UploadClaims = {
  v: 1,
  op: "put",
  key: "files/scan/00112233445566778899aabbccddeeff",
  gid: "1001",
  exp: NOW + 900,
  size: 64,
  mime: "image/png",
  sha256: "a".repeat(64),
  slug: "scan",
  filename: "scan.png",
};

describe("signed URL tokens", () => {
  it("round-trips the claims and checks the operation", async () => {
    const token = await signToken(TEST_URL_SECRET, UPLOAD);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(await verifyToken(TEST_URL_SECRET, token, "put", NOW)).toEqual({ ok: true, claims: UPLOAD });
    expect(await verifyToken(TEST_URL_SECRET, token, "get", NOW)).toEqual({ ok: false, problem: "wrong_operation" });
  });

  it("expires at exp, and a grace period extends it only where asked", async () => {
    const token = await signToken(TEST_URL_SECRET, UPLOAD);
    expect((await verifyToken(TEST_URL_SECRET, token, "put", UPLOAD.exp - 1)).ok).toBe(true);
    expect(await verifyToken(TEST_URL_SECRET, token, "put", UPLOAD.exp)).toEqual({ ok: false, problem: "expired" });
    expect((await verifyToken(TEST_URL_SECRET, token, "put", UPLOAD.exp + 100, 3600)).ok).toBe(true);
    expect(await verifyToken(TEST_URL_SECRET, token, "put", UPLOAD.exp + 3600, 3600)).toEqual({ ok: false, problem: "expired" });
  });

  it("refuses edited claims, another key's signature and garbage", async () => {
    const token = await signToken(TEST_URL_SECRET, UPLOAD);
    const [body, sig] = token.split(".") as [string, string];
    const widened = btoa(JSON.stringify({ ...UPLOAD, size: 10 * 1024 * 1024 })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(await verifyToken(TEST_URL_SECRET, `${widened}.${sig}`, "put", NOW)).toEqual({ ok: false, problem: "bad_signature" });
    expect(await verifyToken(`${TEST_URL_SECRET}-other`, token, "put", NOW)).toEqual({ ok: false, problem: "bad_signature" });
    expect(await verifyToken(TEST_URL_SECRET, `${body}.${sig}.x`, "put", NOW)).toEqual({ ok: false, problem: "malformed" });
    expect(await verifyToken(TEST_URL_SECRET, "not-a-token", "put", NOW)).toEqual({ ok: false, problem: "malformed" });
    expect(await verifyToken(TEST_URL_SECRET, `${body}.!!`, "put", NOW)).toEqual({ ok: false, problem: "malformed" });
    // A signature spelled another way (the spare bits of base64url's last character) is refused.
    const last = sig.at(-1)!;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const twin = alphabet[(alphabet.indexOf(last) & ~3) | ((alphabet.indexOf(last) + 1) & 3)]!;
    expect(await verifyToken(TEST_URL_SECRET, `${body}.${sig.slice(0, -1)}${twin}`, "put", NOW)).toEqual({ ok: false, problem: "malformed" });
    // A correctly signed token with a missing field is still refused.
    const partial = await signToken(TEST_URL_SECRET, { ...UPLOAD, gid: undefined } as unknown as UploadClaims);
    expect(await verifyToken(TEST_URL_SECRET, partial, "put", NOW)).toEqual({ ok: false, problem: "malformed" });
  });

  it("scopes a download token to its key and operation", async () => {
    const claims: DownloadClaims = { v: 1, op: "get", key: UPLOAD.key, gid: "1001", exp: NOW + 600, mime: "image/png", filename: "scan.png" };
    const token = await signToken(TEST_URL_SECRET, claims);
    const ok = await verifyToken(TEST_URL_SECRET, token, "get", NOW);
    expect(ok.ok && ok.claims.key).toBe(UPLOAD.key);
    expect(await verifyToken(TEST_URL_SECRET, token, "put", NOW)).toEqual({ ok: false, problem: "wrong_operation" });
  });
});

describe("file checks", () => {
  it("accepts document and image types, refuses active content", () => {
    expect(checkMime("Application/PDF; charset=binary")).toBe("application/pdf");
    expect(checkMime("application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toContain("wordprocessingml");
    for (const bad of ["text/html", "image/svg+xml", "application/javascript", "application/octet-stream"]) {
      expect(() => checkMime(bad), bad).toThrow(MemoryError);
    }
  });

  it("normalises a SHA-256 and refuses anything else", () => {
    expect(checkSha256(` ${"AB".repeat(32)} `)).toBe("ab".repeat(32));
    expect(() => checkSha256("abc")).toThrow(MemoryError);
  });

  it("makes download names safe for a header", () => {
    const odd = safeFilename('../../etc/"passwd"\r\nX-Evil: 1', "text/plain");
    expect(odd).toMatch(/^[A-Za-z0-9_][A-Za-z0-9._ -]*\.txt$/);
    expect(odd).not.toContain("/");
    expect(safeFilename("Board deck.pdf", "application/pdf")).toBe("Board deck.pdf");
    expect(safeFilename("notes.html", "text/plain")).toBe("notes.txt");
    expect(safeFilename("invoice.pdf.exe", "application/pdf")).toBe("invoice.pdf.pdf");
    expect(safeFilename("", "image/png")).toBe("file.png");
  });

  it("makes a fresh key beside the metadata path", () => {
    const a = blobKey("scan", undefined);
    expect(a).toMatch(/^files\/scan\/[0-9a-f]{32}$/);
    expect(blobKey("scan", undefined)).not.toBe(a);
    expect(blobKey("deck", "snoozly")).toMatch(/^projects\/snoozly\/files\/deck\/[0-9a-f]{32}$/);
    expect(isFileKey(a, undefined)).toBe(true);
    expect(isFileKey(a, "snoozly")).toBe(false);
    expect(isFileKey(`${a}/../x`, undefined)).toBe(false);
    expect(isFileKey("files/scan/not-hex", undefined)).toBe(false);
    expect(isFileKey(blobKey("deck", "snoozly"), "snoozly")).toBe(true);
  });

  it("writes and reads metadata, flagging a file with no extracted text as unscanned", () => {
    const fields = { slug: "scan", title: "Scan", description: "A scan", filename: "scan.png", mime: "image/png", size: 64, sha256: "a".repeat(64), key: UPLOAD.key, capturedAt: "2026-12-13T10:00:00.000Z", savedBy: "claude-test" };
    const bare = readFileMeta({ path: "files/scan.md", content: buildFileMeta(fields, ""), version: "v" })!;
    expect(bare).toMatchObject({ slug: "scan", mime: "image/png", size: 64, key: UPLOAD.key, privacyScan: "none", extractedText: "" });
    const withText = readFileMeta({ path: "files/scan.md", content: buildFileMeta(fields, "Receipt for a desk lamp."), version: "v" })!;
    expect(withText).toMatchObject({ privacyScan: "extracted_text", extractedText: "Receipt for a desk lamp." });
    expect(readFileMeta({ path: "areas/scan.md", content: "", version: "v" })).toBeNull();
  });
});

/** Just enough of an R2 bucket: verifies sha256 on put like R2 and reports it as a checksum. */
function fakeBucket(opts: { failPut?: Error } = {}): R2Like & { objects: Map<string, { bytes: Uint8Array; type: string; sha: string; custom?: Record<string, string> }> } {
  const objects = new Map<string, { bytes: Uint8Array; type: string; sha: string; custom?: Record<string, string> }>();
  const toObj = (key: string): R2ObjectLike | null => {
    const o = objects.get(key);
    if (!o) return null;
    const sha = Uint8Array.from(o.sha.match(/../g)!.map((h) => parseInt(h, 16)));
    return { key, size: o.bytes.length, httpMetadata: { contentType: o.type }, checksums: { sha256: sha.buffer } };
  };
  return {
    objects,
    async head(key) {
      return toObj(key);
    },
    async get(key) {
      const o = toObj(key);
      if (!o) return null;
      const bytes = objects.get(key)!.bytes;
      return { ...o, body: new Blob([bytes as Uint8Array<ArrayBuffer>]).stream() };
    },
    async put(key, value, options) {
      if (opts.failPut) throw opts.failPut;
      const actual = await sha256Hex(value);
      if (actual !== options.sha256) throw new Error("put: The SHA-256 checksum you specified did not match what we received.");
      objects.set(key, { bytes: value, type: options.httpMetadata.contentType, sha: actual, ...(options.customMetadata ? { custom: options.customMetadata } : {}) });
      return toObj(key);
    },
    async delete(keys) {
      for (const key of [keys].flat()) objects.delete(key);
    },
    async list(options) {
      const keys = [...objects.keys()].sort();
      const start = options.cursor ? Number(options.cursor) : 0;
      const limit = options.limit ?? 1000;
      const page = keys.slice(start, start + limit).map((key) => ({ key, size: objects.get(key)!.bytes.length, uploaded: new Date(0) }));
      const truncated = start + limit < keys.length;
      return { objects: page, truncated, ...(truncated ? { cursor: String(start + limit) } : {}) };
    },
  };
}

describe("R2BlobStore", () => {
  it("passes the SHA-256 and content type to R2 and reports the verified checksum", async () => {
    const bucket = fakeBucket();
    const store = new R2BlobStore(bucket);
    const bytes = new TextEncoder().encode("hello");
    const sha = await sha256Hex(bytes);
    expect(await store.put("k", bytes, { contentType: "text/plain", sha256: sha, metadata: { uploader: "1001" } })).toEqual({ key: "k", size: 5, contentType: "text/plain", sha256: sha });
    expect(bucket.objects.get("k")?.custom).toEqual({ uploader: "1001" });
    expect(await store.head("k")).toMatchObject({ sha256: sha });
    const got = await store.get("k");
    expect(new TextDecoder().decode(await new Response(got!.body).arrayBuffer())).toBe("hello");
    expect((await store.list()).objects.map((o) => o.key)).toEqual(["k"]);
    await store.delete("k");
    expect(await store.head("k")).toBeNull();
  });

  it("maps R2's checksum refusal to INVALID_FORMAT and other failures to UPSTREAM_ERROR", async () => {
    const store = new R2BlobStore(fakeBucket());
    await expect(store.put("k", new Uint8Array([1]), { contentType: "text/plain", sha256: "0".repeat(64) })).rejects.toMatchObject({ code: "INVALID_FORMAT" });
    const broken = new R2BlobStore(fakeBucket({ failPut: new TypeError("network") }));
    await expect(broken.put("k", new Uint8Array([1]), { contentType: "text/plain", sha256: await sha256Hex(new Uint8Array([1])) })).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
  });
});
