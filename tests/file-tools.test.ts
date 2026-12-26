// File tools and the /files/ HTTP routes end to end, over the in-memory store and blob store:
// request an upload, PUT the bytes as curl would, complete, search, download and delete. Covers
// signed URL expiry and scope, size and SHA-256 mismatches, the unscanned-image flag and cleanup.
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/core/documents.ts";
import { signToken, type UploadClaims } from "../src/core/files.ts";
import { TOOLS } from "../src/core/tools.ts";
import { MemoryError, type Snapshot, type ToolContext } from "../src/core/types.ts";
import { InMemoryBlobStore } from "../src/store/blobs-memory.ts";
import { InMemoryStore } from "../src/store/memory.ts";
import { handleFileRequest } from "../src/worker/files.ts";
import { fakePng, fileArgs, putBytes, routeDeps, TEST_ORIGIN, TEST_PRINCIPAL, TEST_URL_SECRET, testFileDeps } from "./files-fakes.ts";

const NOW_MS = Date.parse("2026-12-13T10:00:00Z");
const PDF = "application/pdf";

async function setup(opts: { blobs?: InMemoryBlobStore; principal?: string } = {}) {
  const store = new InMemoryStore();
  await store.seed({ "profile.md": "---\nname: profile\ndescription: Who the user is\n---\n- [stated] Alex Example runs Snoozly.\n" });
  const files = testFileDeps(opts.blobs ?? new InMemoryBlobStore(), opts.principal ?? TEST_PRINCIPAL);
  let now = NOW_MS;
  const ctx: ToolContext = { store, actor: { client: "claude-test", user: "alex" }, now: () => new Date(now), files };
  return {
    store,
    files,
    ctx,
    clock: { get: () => now, advance: (ms: number) => (now += ms) },
  };
}

async function call(ctx: ToolContext, name: string, input: Record<string, unknown>): Promise<{ text: string; data: Record<string, unknown> }> {
  const out = await TOOLS.find((t) => t.name === name)!.handler(ctx, input);
  return { text: out.text, data: out.data ?? {} };
}

async function refusal(ctx: ToolContext, name: string, input: Record<string, unknown>): Promise<MemoryError> {
  try {
    await call(ctx, name, input);
  } catch (err) {
    if (err instanceof MemoryError) return err;
    throw err;
  }
  throw new Error(`${name} did not refuse`);
}

function pdfBytes(text = "%PDF-1.7 synthetic board deck"): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Request, upload and complete in one go; returns the completed result. */
async function store(env: Awaited<ReturnType<typeof setup>>, bytes: Uint8Array, mime: string, name: string, complete: Record<string, unknown> = {}) {
  const req = await call(env.ctx, "memory_request_upload", await fileArgs(name, bytes, mime));
  const res = await putBytes(env.files, String(req.data.upload_url), bytes, mime, { now: env.clock.get });
  expect(res.status).toBe(201);
  return call(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: `The ${name} file`, ...complete });
}

describe("upload flow", () => {
  it("stores a PDF: signed URL, PUT, size and SHA-256 check, metadata in Git, bytes in the blob store", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("Board deck.pdf", bytes, PDF));
    expect(req.data).toMatchObject({ path: "files/board-deck.md", slug: "board-deck", method: "PUT", headers: { "Content-Type": PDF } });
    expect(String(req.data.upload_url)).toMatch(new RegExp(`^${TEST_ORIGIN}/files/upload/[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$`));
    expect(req.data.expires_at).toBe("2026-12-13T10:15:00.000Z");
    expect(String(req.data.curl)).toContain(`-H 'Content-Type: ${PDF}' --data-binary @`);

    const res = await putBytes(env.files, String(req.data.upload_url), bytes, PDF, { now: env.clock.get });
    expect(res.status).toBe(201);
    expect(env.files.blobs.size).toBe(1);

    const done = await call(env.ctx, "memory_complete_upload", {
      upload_id: req.data.upload_id,
      description: "Board deck for the December meeting",
      extracted_text: "Board deck. Revenue grew in the pilot. Churn fell after onboarding changes.",
      source: "https://example.com/deck.pdf",
    });
    expect(done.data).toMatchObject({ path: "files/board-deck.md", size: bytes.length, sha256: await sha256Hex(bytes), mime_type: PDF, privacy_scan: "extracted_text" });
    expect(done.text).toContain("checked the extracted text only");
    const meta = (await env.store.get("files/board-deck.md"))!;
    expect(meta.content).toContain("r2_key: files/board-deck/");
    expect(meta.content).not.toContain("%PDF");
    expect(env.store.commits.at(-1)).toMatchObject({ path: "files/board-deck.md", info: { tool: "memory_complete_upload" } });
  });

  it("stores an image with no extracted text, flagged as not privacy-scanned in the result, the metadata and the list", async () => {
    const env = await setup();
    const done = await store(env, fakePng(), "image/png", "receipt.png");
    expect(done.data.privacy_scan).toBe("none");
    expect(done.text).toContain("Not privacy-scanned");
    expect((await env.store.get("files/receipt.md"))!.content).toContain("privacy_scan: none");
    const list = await call(env.ctx, "memory_list", { type: "file" });
    expect(list.data.files).toEqual([expect.objectContaining({ type: "file", path: "files/receipt.md", privacy_scan: "none", mime_type: "image/png" })]);
    expect(list.text).toContain("not privacy-scanned");
    const got = await call(env.ctx, "memory_get_file", { slug: "receipt" });
    expect(got.text).toContain("Not privacy-scanned");
  });

  it("completing twice returns the stored file; a second file with the same name gets its own slug", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", bytes, PDF));
    await putBytes(env.files, String(req.data.upload_url), bytes, PDF, { now: env.clock.get });
    await call(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Deck" });
    const again = await call(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Deck" });
    expect(again.data).toMatchObject({ already_completed: true, path: "files/deck.md" });
    const second = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", pdfBytes("%PDF v2"), PDF));
    expect(second.data.path).toBe("files/deck-2.md");
    expect((await refusal(env.ctx, "memory_request_upload", { ...(await fileArgs("deck.pdf", bytes, PDF)), slug: "deck" })).code).toBe("ALREADY_EXISTS");
  });

  it("treats a lost race between two completions of the same upload as already completed", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", bytes, PDF));
    await putBytes(env.files, String(req.data.upload_url), bytes, PDF, { now: env.clock.get });
    await call(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Deck" });
    // The second call read before the first one committed: its first get sees nothing.
    const realGet = env.store.get.bind(env.store);
    let first = true;
    env.store.get = async (path) => {
      if (first && path === "files/deck.md") {
        first = false;
        return null;
      }
      return realGet(path);
    };
    const again = await call(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Deck" });
    expect(again.data).toMatchObject({ already_completed: true, path: "files/deck.md" });
  });

  it("gives the second of two same-name uploads the next free slug, so no bytes are left behind", async () => {
    const env = await setup();
    const a = pdfBytes("%PDF first");
    const b = pdfBytes("%PDF second");
    const reqA = await call(env.ctx, "memory_request_upload", await fileArgs("scan.pdf", a, PDF));
    const reqB = await call(env.ctx, "memory_request_upload", await fileArgs("scan.pdf", b, PDF));
    expect(reqA.data.slug).toBe("scan");
    expect(reqB.data.slug).toBe("scan");
    expect((await putBytes(env.files, String(reqA.data.upload_url), a, PDF, { now: env.clock.get })).status).toBe(201);
    expect((await putBytes(env.files, String(reqB.data.upload_url), b, PDF, { now: env.clock.get })).status).toBe(201);
    await call(env.ctx, "memory_complete_upload", { upload_id: reqA.data.upload_id, description: "First" });
    const second = await call(env.ctx, "memory_complete_upload", { upload_id: reqB.data.upload_id, description: "Second" });
    expect(second.data.path).toBe("files/scan-2.md");
    // Both files download, each with its own bytes.
    const got = await call(env.ctx, "memory_get_file", { slug: "scan-2" });
    const res = await handleFileRequest(new Request(String(got.data.download_url)), routeDeps(env.files, { now: env.clock.get }));
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(b);
    // A slug asked for explicitly is not moved.
    const reqC = await call(env.ctx, "memory_request_upload", { ...(await fileArgs("other.pdf", pdfBytes("%PDF c"), PDF)), slug: "fixed" });
    const reqD = await call(env.ctx, "memory_request_upload", { ...(await fileArgs("other.pdf", pdfBytes("%PDF d"), PDF)), slug: "fixed" });
    await putBytes(env.files, String(reqC.data.upload_url), pdfBytes("%PDF c"), PDF, { now: env.clock.get });
    await putBytes(env.files, String(reqD.data.upload_url), pdfBytes("%PDF d"), PDF, { now: env.clock.get });
    await call(env.ctx, "memory_complete_upload", { upload_id: reqC.data.upload_id, description: "C" });
    expect((await refusal(env.ctx, "memory_complete_upload", { upload_id: reqD.data.upload_id, description: "D" })).code).toBe("ALREADY_EXISTS");
  });

  it("does not refuse emoji, joiners and right-to-left marks in extracted text", async () => {
    const env = await setup();
    const done = await store(env, pdfBytes(), PDF, "chat.pdf", { extracted_text: "Chat export: \u{1F937}\u200D\u2642\uFE0F fine by me \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\nShalom \u05E9\u05DC\u05D5\u05DD\u200F" });
    expect(done.data.privacy_scan).toBe("extracted_text");
  });

  it("keeps project files under the project", async () => {
    const env = await setup();
    const req = await call(env.ctx, "memory_request_upload", { ...(await fileArgs("plan.pdf", pdfBytes(), PDF)), project: "snoozly" });
    expect(req.data.path).toBe("projects/snoozly/files/plan.md");
  });
});

describe("signed URL scope and expiry at the HTTP routes", () => {
  it("refuses an expired upload URL, a wrong type, a wrong size, a second upload and an unknown user", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", bytes, PDF));
    const url = String(req.data.upload_url);
    expect((await putBytes(env.files, url, bytes, PDF, { now: () => NOW_MS + 15 * 60_000 })).status).toBe(403);
    expect((await putBytes(env.files, url, bytes, "image/png", { now: env.clock.get })).status).toBe(415);
    expect((await putBytes(env.files, url, pdfBytes("%PDF short"), PDF, { now: env.clock.get })).status).toBe(413);
    // A lying Content-Length is caught while reading the body.
    expect((await putBytes(env.files, url, new Uint8Array(bytes.length + 5), PDF, { now: env.clock.get, headers: { "Content-Length": String(bytes.length) } })).status).toBe(413);
    expect((await putBytes(env.files, url, bytes, PDF, { now: env.clock.get, allowed: ["2002"] })).status).toBe(403);
    expect(env.files.blobs.size).toBe(0);
    expect((await putBytes(env.files, url, bytes, PDF, { now: env.clock.get })).status).toBe(201);
    expect((await putBytes(env.files, url, bytes, PDF, { now: env.clock.get })).status).toBe(409);
  });

  it("refuses bytes whose SHA-256 differs from the one requested, storing nothing", async () => {
    const env = await setup();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", pdfBytes("%PDF-1.7 aaaa"), PDF));
    const res = await putBytes(env.files, String(req.data.upload_url), pdfBytes("%PDF-1.7 bbbb"), PDF, { now: env.clock.get });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "sha256_mismatch" });
    expect(env.files.blobs.size).toBe(0);
    // The Worker hashed the bytes itself and never asked storage to keep them.
    expect(env.files.blobs.ops.some((o) => o.op === "put")).toBe(false);
  });

  it("refuses a URL with an edited token, another server's key, the wrong method or a query", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", bytes, PDF));
    const url = String(req.data.upload_url);
    const forged = await signToken("another-server-key-that-is-long-enough", { v: 1, op: "put", key: "files/x/1", gid: TEST_PRINCIPAL, exp: NOW_MS / 1000 + 600, size: 3, mime: PDF, sha256: "0".repeat(64), slug: "x", filename: "x.pdf" } satisfies UploadClaims);
    expect((await putBytes(env.files, `${TEST_ORIGIN}/files/upload/${forged}`, bytes, PDF, { now: env.clock.get })).status).toBe(403);
    const rd = routeDeps(env.files, { now: env.clock.get });
    expect((await handleFileRequest(new Request(url, { method: "POST", body: bytes }), rd)).status).toBe(405);
    expect((await handleFileRequest(new Request(`${url}?x=1`, { method: "PUT", body: bytes }), rd)).status).toBe(404);
    expect((await handleFileRequest(new Request(`${TEST_ORIGIN}/files/other/abc`), rd)).status).toBe(404);
    // An upload URL is not a download URL, and the other way round.
    expect((await handleFileRequest(new Request(url.replace("/upload/", "/download/")), rd)).status).toBe(403);
  });

  it("serves a download only for its key, as an attachment, until it expires or the user is removed", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    await store(env, bytes, PDF, "Board deck.pdf");
    const got = await call(env.ctx, "memory_get_file", { path: "files/board-deck.md" });
    expect(got.data).toMatchObject({ expires_at: "2026-12-13T10:10:00.000Z", filename: "Board deck.pdf", privacy_scan: "none" });
    const url = String(got.data.download_url);
    const rd = routeDeps(env.files, { now: env.clock.get });
    const res = await handleFileRequest(new Request(url), rd);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    expect(res.headers.get("content-type")).toBe(PDF);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="Board deck.pdf"');
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect((await handleFileRequest(new Request(url, { method: "HEAD" }), rd)).status).toBe(200);
    expect((await handleFileRequest(new Request(url, { method: "PUT", body: bytes }), rd)).status).toBe(405);
    expect((await handleFileRequest(new Request(url), routeDeps(env.files, { now: () => NOW_MS + 10 * 60_000 }))).status).toBe(403);
    expect((await handleFileRequest(new Request(url), routeDeps(env.files, { now: env.clock.get, allowed: ["2002"] }))).status).toBe(403);
    // A download URL cannot be used to upload.
    expect((await putBytes(env.files, url.replace("/download/", "/upload/"), bytes, PDF, { now: env.clock.get })).status).toBe(403);
  });
});

describe("storage failures at the HTTP routes", () => {
  it("answers 502 JSON, not a crash, when the blob store fails", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", bytes, PDF));
    env.files.blobs.head = async () => Promise.reject(new Error("bucket unavailable"));
    const res = await putBytes(env.files, String(req.data.upload_url), bytes, PDF, { now: env.clock.get });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "storage_error" });
  });
});

describe("uploads racing", () => {
  /** A PUT whose body the test releases later, to hold an upload open. */
  function heldPut(env: Awaited<ReturnType<typeof setup>>, url: string, bytes: Uint8Array) {
    let release!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 4));
        release = () => {
          controller.enqueue(bytes.subarray(4));
          controller.close();
        };
      },
    });
    const req = new Request(url, { method: "PUT", body, headers: { "Content-Type": PDF }, duplex: "half" } as RequestInit);
    const res = handleFileRequest(req, routeDeps(env.files, { now: env.clock.get }));
    return { res, release: () => release() };
  }

  it("refuses a second upload to the same URL while the first is still arriving", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", bytes, PDF));
    const first = heldPut(env, String(req.data.upload_url), bytes);
    await new Promise((r) => setTimeout(r, 10));
    const second = await putBytes(env.files, String(req.data.upload_url), bytes, PDF, { now: env.clock.get });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: "upload_in_progress" });
    first.release();
    expect((await first.res).status).toBe(201);
  });

  it("undoes an upload that lands while the file is being deleted, and never serves a deleted file", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    await store(env, bytes, PDF, "deck.pdf");
    const got = await call(env.ctx, "memory_get_file", { slug: "deck" });
    const meta = (await env.store.get("files/deck.md"))!;
    const key = meta.content.match(/r2_key: (\S+)/)![1]!;
    // Simulate the race: the marker exists but a PUT got its bytes back in (as if it passed its first check earlier).
    await call(env.ctx, "memory_delete_file", { slug: "deck", version: meta.version });
    env.files.blobs.seed(key, bytes, PDF);
    const dl = await handleFileRequest(new Request(String(got.data.download_url)), routeDeps(env.files, { now: env.clock.get }));
    expect(dl.status).toBe(404);
  });

  it("removes bytes it just stored when the file's deletion marker appeared during the upload", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", bytes, PDF));
    const blobs = env.files.blobs;
    const realHead = blobs.head.bind(blobs);
    let markerChecks = 0;
    // The marker is absent at the first check and present after the write, as when a delete runs in between.
    blobs.head = async (key) => (key.endsWith(".deleted") ? (++markerChecks === 1 ? null : { key, size: 0 }) : realHead(key));
    const res = await putBytes(env.files, String(req.data.upload_url), bytes, PDF, { now: env.clock.get });
    expect(res.status).toBe(410);
    expect(blobs.size).toBe(0);
  });

  it("checks the file name for private data before signing an upload URL", async () => {
    const env = await setup();
    const name = `deploy-${"ghp_" + "Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6".slice(0, 36)}.pdf`;
    const err = await refusal(env.ctx, "memory_request_upload", await fileArgs(name, pdfBytes(), PDF));
    expect(err.code).toBe("PRIVACY_REFUSED");
  });
});

describe("memory_complete_upload checks", () => {
  it("says the bytes have not arrived when the PUT has not happened", async () => {
    const env = await setup();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", pdfBytes(), PDF));
    expect((await refusal(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Deck" })).code).toBe("NOT_FOUND");
  });

  it("rejects and deletes stored bytes whose size or SHA-256 differ (store that reports no checksum)", async () => {
    const blobs = new InMemoryBlobStore(false);
    const env = await setup({ blobs });
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", bytes, PDF));
    const key = (JSON.parse(atob(String(req.data.upload_id).split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/"))) as UploadClaims).key;
    // Bytes that reached the bucket some other way: same size, different content.
    blobs.seed(key, new Uint8Array(bytes.length).fill(7), PDF);
    const sha = await refusal(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Deck" });
    expect(sha.code).toBe("INVALID_FORMAT");
    expect(sha.message).toContain("SHA-256");
    expect(blobs.has(key)).toBe(false);
    blobs.seed(key, new Uint8Array(bytes.length + 1), PDF);
    const size = await refusal(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Deck" });
    expect(size.code).toBe("INVALID_FORMAT");
    expect(size.details).toMatchObject({ expected: bytes.length, actual: bytes.length + 1 });
    expect(blobs.has(key)).toBe(false);
    expect(await env.store.get("files/deck.md")).toBeNull();
  });

  it("hashes the bytes itself when the store reports no checksum, and accepts matching bytes", async () => {
    const blobs = new InMemoryBlobStore(false);
    const env = await setup({ blobs });
    const done = await store(env, pdfBytes(), PDF, "deck.pdf");
    expect(done.data.sha256).toBe(await sha256Hex(pdfBytes()));
    expect(blobs.ops.some((o) => o.op === "get")).toBe(true);
  });

  it("accepts an upload id within the grace hour after expiry, then refuses it; refuses another user's id", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", bytes, PDF));
    await putBytes(env.files, String(req.data.upload_url), bytes, PDF, { now: env.clock.get });
    const other = { ...env.ctx, files: { ...env.files, principal: "2002" } };
    expect((await refusal(other, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Deck" })).code).toBe("FORBIDDEN");
    env.clock.advance(75 * 60_000);
    expect((await refusal(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Deck" })).code).toBe("FORBIDDEN");
    expect((await refusal(env.ctx, "memory_complete_upload", { upload_id: "garbage", description: "Deck" })).code).toBe("FORBIDDEN");
  });

  it("refuses private data in extracted text but keeps the bytes, so the call can be retried with it removed", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("statement.pdf", bytes, PDF));
    await putBytes(env.files, String(req.data.upload_url), bytes, PDF, { now: env.clock.get });
    const card = ["4111", "1111", "1111", "1111"].join(" ");
    const err = await refusal(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Statement", extracted_text: `Paid with card ${card}\nThank you.` });
    expect(err.code).toBe("PRIVACY_REFUSED");
    expect(err.message).toContain("payment_card (line 1)");
    expect(env.files.blobs.size).toBe(1);
    expect(await env.store.get("files/statement.md")).toBeNull();
    const ok = await call(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Statement", extracted_text: "Paid with a card (number removed)." });
    expect(ok.data.privacy_scan).toBe("extracted_text");
  });
});

describe("privacy filter and server-written values", () => {
  it("stores a harmless file whose own SHA-256 holds a Luhn-valid digit run", async () => {
    const env = await setup();
    const { assertNoPrivateData } = await import("../src/core/privacy.ts");
    const trips = (hex: string): boolean => {
      try {
        assertNoPrivateData(`sha256: ${hex}`, { path: "x" });
        return false;
      } catch {
        return true;
      }
    };
    let bytes: Uint8Array = new Uint8Array();
    for (let k = 0; k < 100_000; k++) {
      bytes = new TextEncoder().encode(`%PDF-1.7 harmless ${k}`);
      if (trips(await sha256Hex(bytes))) break;
    }
    expect(trips(await sha256Hex(bytes))).toBe(true);
    const done = await store(env, bytes, PDF, "harmless.pdf");
    expect(done.data.sha256).toBe(await sha256Hex(bytes));
  });
});

describe("stored files in search, get and delete", () => {
  it("finds a file by its extracted text and description", async () => {
    const env = await setup();
    await store(env, pdfBytes(), PDF, "lease.pdf", { extracted_text: "Tenancy agreement for the Shoreditch studio, twelve months from January." });
    const res = await call(env.ctx, "memory_search", { query: "Shoreditch tenancy" });
    expect((res.data.results as Array<Record<string, unknown>>)[0]).toMatchObject({ type: "file", path: "files/lease.md" });
    expect(res.text).toContain("(file) files/lease.md");
  });

  it("deletes the metadata and the bytes, with a version check first", async () => {
    const env = await setup();
    await store(env, pdfBytes(), PDF, "deck.pdf");
    expect((await refusal(env.ctx, "memory_delete_file", { path: "files/deck.md", version: "stale" })).code).toBe("VERSION_CONFLICT");
    expect(env.files.blobs.size).toBe(1);
    const version = (await env.store.get("files/deck.md"))!.version;
    const key = String((await env.store.get("files/deck.md"))!.content.match(/r2_key: (\S+)/)![1]);
    const del = await call(env.ctx, "memory_delete_file", { slug: "deck", version });
    expect(del.data).toMatchObject({ deleted: true, bytes_deleted: true });
    // Only the empty deletion marker is left.
    expect(env.files.blobs.has(key)).toBe(false);
    expect(env.files.blobs.has(`${key}.deleted`)).toBe(true);
    expect(env.files.blobs.size).toBe(1);
    expect(await env.store.get("files/deck.md")).toBeNull();
    expect((await refusal(env.ctx, "memory_get_file", { slug: "deck" })).code).toBe("NOT_FOUND");
  });

  it("does not let a still-valid upload URL bring a deleted file back", async () => {
    const env = await setup();
    const bytes = pdfBytes();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", bytes, PDF));
    await putBytes(env.files, String(req.data.upload_url), bytes, PDF, { now: env.clock.get });
    await call(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Deck" });
    await call(env.ctx, "memory_delete_file", { slug: "deck", version: (await env.store.get("files/deck.md"))!.version });
    expect((await putBytes(env.files, String(req.data.upload_url), bytes, PDF, { now: env.clock.get })).status).toBe(410);
    expect((await refusal(env.ctx, "memory_complete_upload", { upload_id: req.data.upload_id, description: "Deck" })).code).toBe("FORBIDDEN");
    expect(await env.store.get("files/deck.md")).toBeNull();
  });

  it("refuses metadata whose storage key belongs to another file", async () => {
    const env = await setup();
    await store(env, pdfBytes(), PDF, "a.pdf");
    await store(env, pdfBytes("%PDF other"), PDF, "b.pdf");
    const a = (await env.store.get("files/a.md"))!;
    const b = (await env.store.get("files/b.md"))!;
    const aKey = a.content.match(/r2_key: (\S+)/)![1]!;
    const forged = b.content.replace(/r2_key: \S+/, `r2_key: ${aKey}`);
    const saved = await env.store.put("files/b.md", forged, b.version, { tool: "test", actor: env.ctx.actor });
    expect((await refusal(env.ctx, "memory_get_file", { slug: "b" })).code).toBe("INVALID_FORMAT");
    expect((await refusal(env.ctx, "memory_delete_file", { slug: "b", version: saved.version })).code).toBe("INVALID_FORMAT");
    expect(env.files.blobs.has(aKey)).toBe(true);
  });

  it("reports bytes it could not delete instead of failing after the metadata is gone", async () => {
    const env = await setup();
    await store(env, pdfBytes(), PDF, "deck.pdf");
    const version = (await env.store.get("files/deck.md"))!.version;
    env.files.blobs.delete = async () => Promise.reject(new Error("bucket unavailable"));
    const del = await call(env.ctx, "memory_delete_file", { slug: "deck", version });
    expect(del.data).toMatchObject({ deleted: true, bytes_deleted: false });
    expect(String(del.data.key)).toMatch(/^files\/deck\//);
  });
});

describe("memory_clean_up_files", () => {
  it("reports, then removes, old unreferenced bytes and old markers, and never touches stored files or recent uploads", async () => {
    const env = await setup();
    const blobs = env.files.blobs;
    blobs.now = () => new Date(env.clock.get());
    await store(env, pdfBytes(), PDF, "kept.pdf");
    // An upload that was never completed, and one still within its grace hour.
    const old = await call(env.ctx, "memory_request_upload", await fileArgs("abandoned.pdf", pdfBytes("%PDF old"), PDF));
    await putBytes(env.files, String(old.data.upload_url), pdfBytes("%PDF old"), PDF, { now: env.clock.get });
    await store(env, pdfBytes("%PDF gone"), PDF, "gone.pdf");
    await call(env.ctx, "memory_delete_file", { slug: "gone", version: (await env.store.get("files/gone.md"))!.version });
    env.clock.advance(3 * 60 * 60_000);
    const fresh = await call(env.ctx, "memory_request_upload", await fileArgs("fresh.pdf", pdfBytes("%PDF fresh"), PDF));
    await putBytes(env.files, String(fresh.data.upload_url), pdfBytes("%PDF fresh"), PDF, { now: env.clock.get });

    const report = await call(env.ctx, "memory_clean_up_files", {});
    expect(report.data).toMatchObject({ dry_run: true, markers: 1 });
    expect(report.data.orphans).toEqual([expect.stringMatching(/^files\/abandoned\//)]);
    const before = blobs.size;
    const done = await call(env.ctx, "memory_clean_up_files", { dry_run: false });
    expect(done.text).toContain("Removed 1 unreferenced object");
    expect(blobs.size).toBe(before - 2);
    // The stored file and the recent upload are untouched.
    const kept = await call(env.ctx, "memory_get_file", { slug: "kept" });
    expect((await handleFileRequest(new Request(String(kept.data.download_url)), routeDeps(env.files, { now: env.clock.get }))).status).toBe(200);
    await call(env.ctx, "memory_complete_upload", { upload_id: fresh.data.upload_id, description: "Fresh" });
  });
});

describe("without file storage", () => {
  it("answers NOT_CONFIGURED, with the deployment's reason when there is one", async () => {
    const env = await setup();
    const bare: ToolContext = { store: env.store, actor: env.ctx.actor, now: env.ctx.now };
    const args = await fileArgs("deck.pdf", pdfBytes(), PDF);
    const err = await refusal(bare, "memory_request_upload", args);
    expect(err.code).toBe("NOT_CONFIGURED");
    expect(err.hint).toContain("docs/setup.md");
    const half = await refusal({ ...bare, filesProblem: "The FILES bucket is bound but the FILE_URL_SECRET secret is missing." }, "memory_get_file", { slug: "x" });
    expect(half.hint).toContain("FILE_URL_SECRET");
    // Documents still work.
    expect((await call(bare, "memory_save_document", { title: "T", description: "D", source_url: "urn:x:1", source_type: "other", text: "hi" })).data.parts).toBe(0);
  });
});

describe("signing key", () => {
  it("is never echoed in a result", async () => {
    const env = await setup();
    const req = await call(env.ctx, "memory_request_upload", await fileArgs("deck.pdf", pdfBytes(), PDF));
    expect(JSON.stringify(req)).not.toContain(TEST_URL_SECRET);
  });
});

describe("clean-up never touches bytes it cannot account for", () => {
  const old = new Date(NOW_MS - 5 * 3600 * 1000);
  const hex = "0123456789abcdef".repeat(2);

  it("leaves other objects in a shared bucket alone", async () => {
    const env = await setup();
    await store(env, pdfBytes(), PDF, "deck.pdf");
    env.files.blobs.seed("backups/site.zip", pdfBytes("x"), PDF, old);
    env.files.blobs.seed("notes.deleted", pdfBytes("x"), PDF, old);
    env.files.blobs.seed(`files/lost/${hex}`, pdfBytes("x"), PDF, old);
    const out = await call(env.ctx, "memory_clean_up_files", { dry_run: false });
    expect(out.data.orphans).toEqual([`files/lost/${hex}`]);
    expect(env.files.blobs.has("backups/site.zip")).toBe(true);
    expect(env.files.blobs.has("notes.deleted")).toBe(true);
  });

  it("keeps the bytes of a file whose metadata can no longer be parsed", async () => {
    const env = await setup();
    env.files.blobs.now = () => old;
    const kept = await store(env, pdfBytes(), PDF, "deck.pdf");
    const other = await store(env, pdfBytes("other"), PDF, "other.pdf");
    expect(other.data.path).toBe("files/other.md");
    const meta = (await env.store.get("files/deck.md"))!;
    await env.store.put("files/deck.md", meta.content.replace("---\n", "---\nbroken: [\n"), String(kept.data.version), { tool: "test", actor: env.ctx.actor });
    env.clock.advance(5 * 3600 * 1000);
    const out = await call(env.ctx, "memory_clean_up_files", { dry_run: false });
    expect(out.data.orphans).toEqual([]);
  });

  it("keeps bytes that only a note in a folder unknown to the server names, which the normal snapshot leaves out", async () => {
    const env = await setup();
    await store(env, pdfBytes(), PDF, "deck.pdf");
    const key = `files/old-deck/${hex}`;
    env.files.blobs.seed(key, pdfBytes("x"), PDF, old);
    const full = env.store.snapshot.bind(env.store);
    env.store.snapshot = async (opts) => {
      const snap = await full(opts);
      const files = opts?.includeEvals ? [...snap.files, { path: "archive/notes.md", content: `Kept at ${key}\n`, version: "v" }] : snap.files;
      return { ...snap, files };
    };
    env.clock.advance(5 * 3600 * 1000);
    expect((await call(env.ctx, "memory_clean_up_files", {})).data.orphans).toEqual([]);
  });

  it("refuses to remove anything when the memory names no stored file at all", async () => {
    const env = await setup();
    env.files.blobs.seed(`files/deck/${hex}`, pdfBytes("x"), PDF, old);
    expect((await call(env.ctx, "memory_clean_up_files", {})).data.orphans).toHaveLength(1);
    expect((await refusal(env.ctx, "memory_clean_up_files", { dry_run: false })).code).toBe("FORBIDDEN");
    expect(env.files.blobs.has(`files/deck/${hex}`)).toBe(true);
  });

  it("carries on from its cursor, so keys past the first 5,000 are reached", async () => {
    const env = await setup();
    await store(env, pdfBytes(), PDF, "deck.pdf");
    for (let i = 0; i < 5200; i++) env.files.blobs.seed(`files/a/${i.toString(16).padStart(32, "0")}`, new Uint8Array(1), PDF, new Date(NOW_MS));
    env.files.blobs.seed(`files/z/${hex}`, new Uint8Array(1), PDF, old);
    const first = await call(env.ctx, "memory_clean_up_files", {});
    expect(first.data).toMatchObject({ more: true, orphans: [] });
    expect(first.text).toContain(String(first.data.cursor));
    const second = await call(env.ctx, "memory_clean_up_files", { cursor: first.data.cursor });
    expect(second.data).toMatchObject({ more: false, orphans: [`files/z/${hex}`] });
  });
});

describe("clients without a shell, and names from one", () => {
  it("gives a plain download link and pages through all the extracted text", async () => {
    const env = await setup();
    const text = Array.from({ length: 1500 }, (_, i) => `Line ${i} of the board deck.`).join("\n");
    await store(env, pdfBytes(), PDF, "deck.pdf", { extracted_text: text });
    let read = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page: { text: string; data: Record<string, unknown> } = await call(env.ctx, "memory_get_file", { slug: "deck", offset });
      expect(page.text).toContain(`open this link in a browser: ${String(page.data.download_url)}`);
      read += page.data.extracted_text as string;
      offset = page.data.next_offset as number | undefined;
      if (offset !== undefined) expect(page.text).toContain(`offset ${offset}`);
    }
    expect(read).toBe(text);
  });

  it("keeps only the last part of a file name that is a path", async () => {
    const env = await setup();
    const out = await store(env, pdfBytes(), PDF, "../../home/alex/deck.pdf");
    expect(out.data).toMatchObject({ filename: "deck.pdf", path: "files/deck.md" });
    expect((await store(env, pdfBytes("b"), PDF, "C:\\Users\\alex\\plan.pdf")).data.filename).toBe("plan.pdf");
  });
});

describe("memory held by uploads", () => {
  it("answers 503 with Retry-After when uploads already in progress would fill the isolate, then accepts again", async () => {
    const env = await setup();
    const size = 25 * 1024 * 1024;
    const urls: string[] = [];
    for (const name of ["a.pdf", "b.pdf", "c.pdf"]) {
      const req = await call(env.ctx, "memory_request_upload", { filename: name, mime_type: PDF, size, sha256: "0".repeat(64) });
      urls.push(String(req.data.upload_url));
    }
    const finish: Array<() => void> = [];
    const send = (url: string): Promise<Response> => {
      const body = new ReadableStream<Uint8Array>({ start: (c) => void finish.push(() => c.close()) });
      const init = { method: "PUT", body, duplex: "half", headers: { "Content-Type": PDF } } as RequestInit;
      return handleFileRequest(new Request(url, init), routeDeps(env.files, { now: env.clock.get }));
    };
    const slow = [send(urls[0]!), send(urls[1]!)];
    await new Promise((r) => setTimeout(r, 20));
    const refused = await send(urls[2]!);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBeTruthy();
    finish.forEach((f) => f());
    for (const r of await Promise.all(slow)) expect(r.status).toBe(413);
    const last = send(urls[2]!);
    await new Promise((r) => setTimeout(r, 20));
    finish.at(-1)!();
    expect((await last).status).toBe(413);
  });
});

/** One Worker isolate's view of a shared store: like GitHubStore, it reuses its last snapshot unless asked for a fresh one. */
function isolateView(shared: InMemoryStore): InMemoryStore {
  let cached: Snapshot | undefined;
  const snapshot: InMemoryStore["snapshot"] = async (opts = {}) => {
    if (!cached || opts.fresh) cached = await shared.snapshot(opts);
    return cached;
  };
  return new Proxy(shared, {
    get(target, key) {
      if (key === "snapshot") return snapshot;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}

describe("two apps served by different isolates", () => {
  it("sees at once what the other one stored, completed or deleted", async () => {
    const env = await setup();
    const a: ToolContext = { ...env.ctx, store: isolateView(env.store) };
    const b: ToolContext = { ...env.ctx, store: isolateView(env.store) };
    await call(b, "memory_list", {}); // b now holds a snapshot from before the upload

    const png = fakePng();
    const req = await call(a, "memory_request_upload", await fileArgs("scan.png", png, "image/png"));
    await putBytes(env.files, String(req.data.upload_url), png, "image/png", { now: env.clock.get });
    const complete = { upload_id: req.data.upload_id, description: "A scan" };
    const done = await call(a, "memory_complete_upload", complete);

    expect((await call(b, "memory_get_file", { path: "files/scan.md" })).data.version).toBe(done.data.version);

    // A third isolate still remembers the file after it is gone.
    const c: ToolContext = { ...env.ctx, store: isolateView(env.store) };
    await call(c, "memory_list", {});
    const del = await call(a, "memory_delete_file", { path: "files/scan.md", version: done.data.version });
    expect(del.data.deleted).toBe(true);
    expect((await refusal(b, "memory_get_file", { path: "files/scan.md" })).code).toBe("NOT_FOUND");
    expect((await refusal(c, "memory_delete_file", { path: "files/scan.md", version: String(done.data.version) })).code).toBe("NOT_FOUND");
  });

  it("recognises a completed upload and a taken slug from an old snapshot", async () => {
    const env = await setup();
    const views = Array.from({ length: 3 }, (): ToolContext => ({ ...env.ctx, store: isolateView(env.store) }));
    for (const v of views) await call(v, "memory_list", {});
    const [a, b, c] = views as [ToolContext, ToolContext, ToolContext];
    const png = fakePng();
    const args = await fileArgs("scan.png", png, "image/png");
    const req = await call(a, "memory_request_upload", args);
    await putBytes(env.files, String(req.data.upload_url), png, "image/png", { now: env.clock.get });
    const complete = { upload_id: req.data.upload_id, description: "A scan" };
    await call(a, "memory_complete_upload", complete);
    expect((await call(b, "memory_complete_upload", complete)).data).toMatchObject({ path: "files/scan.md", already_completed: true });
    expect((await refusal(c, "memory_request_upload", { ...args, slug: "scan" })).code).toBe("ALREADY_EXISTS");
    expect((await call(c, "memory_request_upload", args)).data.path).toBe("files/scan-2.md");
  });
});
