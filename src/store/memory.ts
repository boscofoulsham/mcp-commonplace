// In-memory MemoryStore for tests and demos. Versions are content hashes, like Git blob SHAs.
import { assertCommitPaths } from "../core/paths.ts";
import { MemoryError, type CommitInfo, type CommittedFiles, type FileChange, type LastCommit, type MemoryStore, type Snapshot, type StoredFile, type Version } from "../core/types.ts";

async function sha1Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const buf = new Uint8Array(header.length + bytes.length);
  buf.set(header, 0);
  buf.set(bytes, header.length);
  const digest = await crypto.subtle.digest("SHA-1", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Git blob SHA of a UTF-8 string (same value GitHub reports as a file's sha). */
export const gitBlobSha = sha1Hex;

export interface RecordedCommit {
  op: "put" | "delete" | "commit";
  path: string;
  info: CommitInfo;
}

export class InMemoryStore implements MemoryStore {
  private files = new Map<string, StoredFile>();
  readonly commits: RecordedCommit[] = [];
  /** Set by tests of the nightly tidy; this store has no clock of its own. */
  last: LastCommit | null = null;

  /** Seed files without recording commits. */
  async seed(entries: Record<string, string>): Promise<void> {
    for (const [path, content] of Object.entries(entries)) {
      this.files.set(path, { path, content, version: await sha1Hex(content) });
    }
  }

  async snapshot(opts: { includeEvals?: boolean; fresh?: boolean } = {}): Promise<Snapshot> {
    const files = [...this.files.values()]
      .filter((f) => opts.includeEvals || !f.path.startsWith("evals/"))
      .sort((a, b) => a.path.localeCompare(b.path));
    const head = await sha1Hex(files.map((f) => `${f.path}:${f.version}`).join("\n"));
    return { head, files: files.map((f) => ({ ...f })) };
  }

  async get(path: string): Promise<StoredFile | null> {
    const f = this.files.get(path);
    return f ? { ...f } : null;
  }

  async put(path: string, content: string, expectedVersion: Version | null, info: CommitInfo): Promise<StoredFile> {
    // Before the check: nothing may wait between the check and the write, or two writers with one version both succeed.
    const version = await sha1Hex(content);
    const current = this.files.get(path);
    if (expectedVersion === null && current) {
      throw new MemoryError("ALREADY_EXISTS", `${path} already exists`, { details: { current: current.version } });
    }
    if (expectedVersion !== null) {
      if (!current) throw new MemoryError("NOT_FOUND", `${path} does not exist`);
      if (current.version !== expectedVersion) {
        throw new MemoryError("VERSION_CONFLICT", `${path} has changed since you read it`, {
          details: { current: current.version },
          hint: "Read the file again and retry with the new version.",
        });
      }
    }
    const file = { path, content, version };
    this.files.set(path, file);
    this.commits.push({ op: "put", path, info });
    return { ...file };
  }

  async delete(path: string, expectedVersion: Version, info: CommitInfo): Promise<void> {
    const current = this.files.get(path);
    if (!current) throw new MemoryError("NOT_FOUND", `${path} does not exist`);
    if (current.version !== expectedVersion) {
      throw new MemoryError("VERSION_CONFLICT", `${path} has changed since you read it`, {
        details: { current: current.version },
      });
    }
    this.files.delete(path);
    this.commits.push({ op: "delete", path, info });
  }

  async commitMany(changes: FileChange[], expectedHead: string, info: CommitInfo, subject: string): Promise<CommittedFiles> {
    assertCommitPaths(changes.map((c) => c.path), info.tool);
    const head = (await this.snapshot()).head;
    if (head !== expectedHead) {
      throw new MemoryError("VERSION_CONFLICT", "The memory changed since it was read", { details: { current: head } });
    }
    for (const c of changes) if (c.create && this.files.has(c.path)) throw new MemoryError("ALREADY_EXISTS", `${c.path} already exists`);
    const out: CommittedFiles = [];
    for (const c of changes) {
      if (c.content === null) {
        this.files.delete(c.path);
        continue;
      }
      const file = { path: c.path, content: c.content, version: await sha1Hex(c.content) };
      this.files.set(c.path, file);
      out.push({ ...file });
    }
    this.commits.push({ op: "commit", path: subject, info });
    return Object.assign(out, { commit: (await this.snapshot()).head });
  }

  async lastCommit(): Promise<LastCommit | null> {
    return this.last;
  }
}
