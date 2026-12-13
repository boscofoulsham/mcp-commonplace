// In-memory BlobStore for tests and demos. Behaves like R2 where the file tools depend on it: a put
// with a SHA-256 that does not match the bytes is refused, and head reports the verified checksum.
import { sha256Hex } from "../core/documents.ts";
import { MemoryError, type BlobInfo, type BlobStore } from "../core/types.ts";

interface Entry {
  bytes: Uint8Array;
  contentType: string;
  sha256?: string;
  metadata: Record<string, string>;
}

export class InMemoryBlobStore implements BlobStore {
  private readonly objects = new Map<string, Entry>();
  /** Every operation, for assertions. */
  readonly ops: Array<{ op: "head" | "put" | "get" | "delete"; key: string }> = [];

  /**
   * @param reportChecksums When false, head and get omit sha256, as R2 does for objects written
   * without a checksum; the file tools must then hash the bytes themselves.
   */
  private readonly reportChecksums: boolean;

  constructor(reportChecksums = true) {
    this.reportChecksums = reportChecksums;
  }

  /** Stores bytes without any check or checksum, to simulate an object written some other way. */
  seed(key: string, bytes: Uint8Array, contentType = "application/octet-stream"): void {
    this.objects.set(key, { bytes: new Uint8Array(bytes), contentType, metadata: {} });
  }

  has(key: string): boolean {
    return this.objects.has(key);
  }

  get size(): number {
    return this.objects.size;
  }

  private info(key: string, e: Entry): BlobInfo {
    return { key, size: e.bytes.length, contentType: e.contentType, ...(this.reportChecksums && e.sha256 ? { sha256: e.sha256 } : {}) };
  }

  async head(key: string): Promise<BlobInfo | null> {
    this.ops.push({ op: "head", key });
    const e = this.objects.get(key);
    return e ? this.info(key, e) : null;
  }

  async put(key: string, bytes: Uint8Array, opts: { contentType: string; sha256: string; metadata?: Record<string, string> }): Promise<BlobInfo> {
    this.ops.push({ op: "put", key });
    const actual = await sha256Hex(bytes);
    if (actual !== opts.sha256) {
      throw new MemoryError("INVALID_FORMAT", "The bytes received do not match the SHA-256 given when the upload was requested.");
    }
    const e = { bytes: new Uint8Array(bytes), contentType: opts.contentType, sha256: actual, metadata: { ...opts.metadata } };
    this.objects.set(key, e);
    return this.info(key, e);
  }

  async get(key: string): Promise<{ info: BlobInfo; body: ReadableStream<Uint8Array> } | null> {
    this.ops.push({ op: "get", key });
    const e = this.objects.get(key);
    if (!e) return null;
    const bytes = e.bytes;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes));
        controller.close();
      },
    });
    return { info: this.info(key, e), body };
  }

  async delete(key: string): Promise<void> {
    this.ops.push({ op: "delete", key });
    this.objects.delete(key);
  }
}
