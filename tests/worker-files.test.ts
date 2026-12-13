// Worker wiring for file storage (src/worker/index.ts and files.ts): /files/ routes are served
// before the OAuth provider, only when the bucket and signing key are both set, and tools get file
// deps bound to the caller. Synthetic values only.
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/core/documents.ts";
import { signToken } from "../src/core/files.ts";
import { MIN_URL_SECRET_CHARS } from "../src/core/files.ts";
import worker from "../src/worker/index.ts";
import { fileDepsFromEnv } from "../src/worker/files.ts";
import { TEST_URL_SECRET } from "./files-fakes.ts";

const ORIGIN = "https://mcp-commonplace.example.workers.dev";
const RESOURCE = `${ORIGIN}/mcp`;
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

/** Minimal R2 bucket stand-in, enough for put, head and get through the binding. */
function bucket() {
  const objects = new Map<string, { bytes: Uint8Array; type: string }>();
  return {
    objects,
    async head(key: string) {
      const o = objects.get(key);
      return o ? { key, size: o.bytes.length, httpMetadata: { contentType: o.type } } : null;
    },
    async get(key: string) {
      const o = objects.get(key);
      return o ? { key, size: o.bytes.length, httpMetadata: { contentType: o.type }, body: new Blob([o.bytes as Uint8Array<ArrayBuffer>]).stream() } : null;
    },
    async put(key: string, value: Uint8Array, opts: { httpMetadata: { contentType: string }; sha256: string }) {
      if ((await sha256Hex(value)) !== opts.sha256) throw new Error("checksum mismatch");
      objects.set(key, { bytes: value, type: opts.httpMetadata.contentType });
      return { key, size: value.length };
    },
    async delete(key: string) {
      objects.delete(key);
    },
  };
}

function env(overrides: Record<string, unknown> = {}): Env {
  return {
    MCP_RESOURCE: RESOURCE,
    ALLOWED_GITHUB_IDS: "1001",
    MEMORY_REPO: "alice/memory",
    GITHUB_CLIENT_ID: "Iv1.synthetic",
    GITHUB_CLIENT_SECRET: "synthetic-client-value",
    MEMORY_GITHUB_TOKEN: "synthetic-storage-value",
    FILES: bucket(),
    FILE_URL_SECRET: TEST_URL_SECRET,
    ...overrides,
  } as unknown as Env;
}

async function uploadUrl(gid = "1001"): Promise<{ url: string; bytes: Uint8Array }> {
  const bytes = new TextEncoder().encode("%PDF synthetic");
  const token = await signToken(TEST_URL_SECRET, {
    v: 1,
    op: "put",
    key: "files/deck/0123456789abcdef0123456789abcdef",
    gid,
    exp: Math.floor(Date.now() / 1000) + 600,
    size: bytes.length,
    mime: "application/pdf",
    sha256: await sha256Hex(bytes),
    slug: "deck",
    filename: "deck.pdf",
  });
  return { url: `${ORIGIN}/files/upload/${token}`, bytes };
}

describe("fileDepsFromEnv", () => {
  it("is off without a bucket, reports a missing or short key, and binds deps to the caller", () => {
    expect(fileDepsFromEnv({}, RESOURCE, "1001")).toEqual({});
    const b = bucket() as unknown as R2Bucket;
    expect(fileDepsFromEnv({ FILES: b }, RESOURCE, "1001").problem).toContain("FILE_URL_SECRET");
    expect(fileDepsFromEnv({ FILES: b, FILE_URL_SECRET: "x".repeat(MIN_URL_SECRET_CHARS - 1) }, RESOURCE, "1001").problem).toContain(String(MIN_URL_SECRET_CHARS));
    expect(fileDepsFromEnv({ FILES: b, FILE_URL_SECRET: "<paste-a-random-value-here-at-least-32>" }, RESOURCE, "1001").problem).toContain("placeholder");
    expect(fileDepsFromEnv({ FILES: b, FILE_URL_SECRET: "ab".repeat(20) }, RESOURCE, "1001").problem).toContain("not random");
    const ok = fileDepsFromEnv({ FILES: b, FILE_URL_SECRET: TEST_URL_SECRET }, RESOURCE, "1001");
    expect(ok.files).toMatchObject({ baseUrl: ORIGIN, principal: "1001", urlSecret: TEST_URL_SECRET });
    expect(ok.problem).toBeUndefined();
  });
});

describe("default export /files/ routes", () => {
  it("accepts a signed upload without an OAuth token, and serves nothing under /files/ when storage is off", async () => {
    const e = env();
    const { url, bytes } = await uploadUrl();
    const put = await worker.fetch(new Request(url, { method: "PUT", body: bytes, headers: { "Content-Type": "application/pdf", "Content-Length": String(bytes.length) } }), e, ctx);
    expect(put.status).toBe(201);
    expect((e.FILES as unknown as ReturnType<typeof bucket>).objects.size).toBe(1);
    const off = await worker.fetch(new Request(url, { method: "PUT", body: bytes }), env({ FILES: undefined }), ctx);
    expect(off.status).toBe(404);
    const halfSet = await worker.fetch(new Request(url, { method: "PUT", body: bytes }), env({ FILE_URL_SECRET: undefined }), ctx);
    expect(halfSet.status).toBe(404);
  });

  it("re-checks ALLOWED_GITHUB_IDS on every use, so removing a user cuts off their URLs", async () => {
    const { url, bytes } = await uploadUrl("1001");
    const res = await worker.fetch(
      new Request(url, { method: "PUT", body: bytes, headers: { "Content-Type": "application/pdf" } }),
      env({ ALLOWED_GITHUB_IDS: "2002" }),
      ctx,
    );
    expect(res.status).toBe(403);
  });

  it("still sends other paths to the OAuth provider", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`), env(), ctx);
    expect(res.status).toBe(200);
  });
});
