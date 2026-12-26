// BlobStore over a Cloudflare R2 bucket binding (docs/setup.md, "File storage"). Runtime-agnostic:
// the binding is typed structurally (R2Like), so this module needs no Workers types and tests can
// pass a fake bucket.
import { MemoryError, type BlobInfo, type BlobStore } from "../core/types.ts";

/** The parts of R2's object shape this store reads. */
export interface R2ObjectLike {
  key: string;
  size: number;
  httpMetadata?: { contentType?: string };
  checksums?: { sha256?: ArrayBuffer };
}

/** The parts of an R2Bucket binding this store calls. */
export interface R2Like {
  head(key: string): Promise<R2ObjectLike | null>;
  get(key: string): Promise<(R2ObjectLike & { body: ReadableStream<Uint8Array> }) | null>;
  put(
    key: string,
    value: Uint8Array,
    options: { httpMetadata: { contentType: string }; sha256: string; customMetadata?: Record<string, string> },
  ): Promise<R2ObjectLike | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options: { cursor?: string; limit?: number }): Promise<{ objects: Array<{ key: string; size: number; uploaded: Date }>; truncated: boolean; cursor?: string }>;
}

function hex(buf: ArrayBuffer | undefined): string | undefined {
  if (!buf || buf.byteLength !== 32) return undefined;
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function info(o: R2ObjectLike): BlobInfo {
  const sha256 = hex(o.checksums?.sha256);
  return {
    key: o.key,
    size: o.size,
    ...(o.httpMetadata?.contentType ? { contentType: o.httpMetadata.contentType } : {}),
    ...(sha256 ? { sha256 } : {}),
  };
}

function upstream(action: string, err: unknown): MemoryError {
  const name = err instanceof Error ? err.name : typeof err;
  return new MemoryError("UPSTREAM_ERROR", `File storage failed to ${action} (${name}).`, { hint: "This is usually temporary; try again shortly." });
}

export class R2BlobStore implements BlobStore {
  private readonly bucket: R2Like;

  constructor(bucket: R2Like) {
    this.bucket = bucket;
  }

  async head(key: string): Promise<BlobInfo | null> {
    try {
      const o = await this.bucket.head(key);
      return o ? info(o) : null;
    } catch (err) {
      throw upstream("read file details", err);
    }
  }

  async put(key: string, bytes: Uint8Array, opts: { contentType: string; sha256: string; metadata?: Record<string, string> }): Promise<BlobInfo> {
    let o: R2ObjectLike | null;
    try {
      // R2 hashes what it receives and refuses the write when it differs from sha256.
      o = await this.bucket.put(key, bytes, {
        httpMetadata: { contentType: opts.contentType },
        sha256: opts.sha256,
        ...(opts.metadata ? { customMetadata: opts.metadata } : {}),
      });
    } catch (err) {
      // R2 documents the sha256 option as an integrity check but not the error it throws, so the refusal is
      // recognised by its text: seen in Cloudflare's local R2 simulation (scripts/files-check), not yet on hosted
      // R2. Anything else maps to UPSTREAM_ERROR, and memory_complete_upload checks the SHA-256 again either way.
      const message = err instanceof Error ? err.message : "";
      if (/sha-?256|checksum|digest/i.test(message)) {
        throw new MemoryError("INVALID_FORMAT", "The bytes received do not match the SHA-256 given when the upload was requested.", {
          hint: "Check that you uploaded the same file you hashed, then request a new upload.",
        });
      }
      throw upstream("store the file", err);
    }
    if (!o) throw upstream("store the file", null);
    return info(o);
  }

  async get(key: string): Promise<{ info: BlobInfo; body: ReadableStream<Uint8Array> } | null> {
    try {
      const o = await this.bucket.get(key);
      return o ? { info: info(o), body: o.body } : null;
    } catch (err) {
      throw upstream("read the file", err);
    }
  }

  async delete(keys: string | string[]): Promise<void> {
    try {
      if (typeof keys === "string") await this.bucket.delete(keys);
      // One R2 call takes at most 1,000 keys.
      else for (let i = 0; i < keys.length; i += 1000) await this.bucket.delete(keys.slice(i, i + 1000));
    } catch (err) {
      throw upstream("delete the file", err);
    }
  }

  async list(cursor?: string): Promise<{ objects: Array<{ key: string; size: number; uploaded: Date }>; cursor?: string }> {
    try {
      const page = await this.bucket.list({ ...(cursor ? { cursor } : {}), limit: 1000 });
      return { objects: page.objects.map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded })), ...(page.truncated && page.cursor ? { cursor: page.cursor } : {}) };
    } catch (err) {
      throw upstream("list stored files", err);
    }
  }
}
