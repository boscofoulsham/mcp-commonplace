// MemoryStore over a local directory, normally a clone of the private memory repo (DESIGN 2.8).
// Node only. Never import this from github.ts or any Worker code.
//
// Versions are Git blob SHAs, the same values GitHub reports, so a version read here matches the
// remote after a push. Paths that leave the root or pass through a symlink are refused. Writes are
// atomic (temp file in the same directory, then rename). With gitCommit, each write is one commit
// carrying the same audit trailers as the GitHub store.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { assertCommitPaths } from "../core/paths.ts";
import { isUsedPath, NOT_TEXT, NOT_UTF8, SYMLINK, unreadError } from "../core/unread.ts";
import { MemoryError, type CommitInfo, type CommittedFiles, type FileChange, type LastCommit, type MemoryStore, type Snapshot, type StoredFile, type UnreadFile, type Version } from "../core/types.ts";
import { commitMessage, type CommitOp } from "./commit.ts";
import { gitBlobSha } from "./memory.ts";

export interface FsStoreOptions {
  root: string;
  /** Run `git add` and `git commit` in the root after each put or delete. Default false. */
  gitCommit?: boolean;
}

export class FsStore implements MemoryStore {
  readonly root: string;
  readonly gitCommit: boolean;
  /** Serialises writes so the version check and the rename cannot interleave within this process. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: FsStoreOptions) {
    this.root = resolve(opts.root);
    this.gitCommit = opts.gitCommit ?? false;
  }

  async snapshot(opts: { includeEvals?: boolean; fresh?: boolean } = {}): Promise<Snapshot> {
    const files: StoredFile[] = [];
    const missed: UnreadFile[] = [];
    await this.walk(this.root, "", opts.includeEvals === true, files, missed);
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const head = await gitBlobSha(files.map((f) => `${f.path}:${f.version}`).join("\n"));
    const unread = missed.filter((u) => isUsedPath(u.path) || (opts.includeEvals === true && u.reason === NOT_UTF8)).sort((a, b) => (a.path < b.path ? -1 : 1));
    return { head, files, ...(unread.length > 0 ? { unread } : {}) };
  }

  async get(path: string): Promise<StoredFile | null> {
    const abs = await this.resolveSafe(path);
    const content = await readIfFile(abs, path);
    if (content === null) return null;
    return { path, content, version: await gitBlobSha(content) };
  }

  put(path: string, content: string, expectedVersion: Version | null, info: CommitInfo): Promise<StoredFile> {
    return this.exclusive(async () => {
      const abs = await this.resolveSafe(path);
      const existing = await readIfFile(abs, path);
      const current = existing === null ? null : await gitBlobSha(existing);
      if (expectedVersion === null && current !== null) {
        throw new MemoryError("ALREADY_EXISTS", `${path} already exists`, { details: { current } });
      }
      if (expectedVersion !== null) {
        if (current === null) throw new MemoryError("NOT_FOUND", `${path} does not exist`);
        if (current !== expectedVersion) {
          throw new MemoryError("VERSION_CONFLICT", `${path} has changed since you read it`, {
            details: { current },
            hint: "Read the file again and retry with the new version.",
          });
        }
      }
      await this.mkdirSafe(path);
      await atomicWrite(abs, content);
      await this.commit(expectedVersion === null ? "create" : "put", path, info);
      return { path, content, version: await gitBlobSha(content) };
    });
  }

  delete(path: string, expectedVersion: Version, info: CommitInfo): Promise<void> {
    return this.exclusive(async () => {
      const abs = await this.resolveSafe(path);
      const existing = await readIfFile(abs, path);
      if (existing === null) throw new MemoryError("NOT_FOUND", `${path} does not exist`);
      const current = await gitBlobSha(existing);
      if (current !== expectedVersion) {
        throw new MemoryError("VERSION_CONFLICT", `${path} has changed since you read it`, {
          details: { current },
          hint: "Read the file again and retry with the new version.",
        });
      }
      await unlink(abs);
      await this.commit("delete", path, info);
    });
  }

  /**
   * Applies every change, then one commit (with gitCommit), if the directory's head is still expectedHead. When a
   * write fails part-way the files already changed are put back; only a crash can leave the directory mixed.
   */
  commitMany(changes: FileChange[], expectedHead: string, info: CommitInfo, subject: string): Promise<CommittedFiles> {
    return this.exclusive(async () => {
      assertCommitPaths(changes.map((c) => c.path), info.tool);
      const head = (await this.snapshot()).head;
      if (head !== expectedHead) {
        throw new MemoryError("VERSION_CONFLICT", "The memory directory changed since it was read", { details: { current: head } });
      }
      // Resolve every path before touching any file, so a bad path stops the whole commit.
      const targets = await Promise.all(changes.map(async (c) => ({ c, abs: await this.resolveSafe(c.path) })));
      const out: CommittedFiles = [];
      const before: Array<{ abs: string; content: string | null }> = [];
      try {
        for (const { c, abs } of targets) {
          const content = await readIfFile(abs, c.path);
          if (c.create && content !== null) throw new MemoryError("ALREADY_EXISTS", `${c.path} already exists`);
          before.push({ abs, content });
          if (c.content === null) {
            await rm(abs, { force: true });
            continue;
          }
          await this.mkdirSafe(c.path);
          await atomicWrite(abs, c.content);
          out.push({ path: c.path, content: c.content, version: await gitBlobSha(c.content) });
        }
      } catch (err) {
        for (const { abs, content } of before.reverse()) {
          await (content === null ? rm(abs, { force: true }) : atomicWrite(abs, content)).catch(() => undefined);
        }
        throw err;
      }
      if (this.gitCommit) {
        const paths = changes.map((c) => c.path);
        try {
          await git(this.root, ["add", "--all", "--", ...paths]);
          await git(this.root, ["commit", "--quiet", "-m", commitMessage("put", subject, info), "--", ...paths]);
          out.commit = (await git(this.root, ["rev-parse", "HEAD"])).trim();
        } catch (err) {
          const detail = err instanceof Error ? err.message.split("\n")[0] : String(err);
          throw new MemoryError("UPSTREAM_ERROR", `The changes under ${subject} were saved but git commit failed: ${detail}`, {
            hint: "Check that the memory directory is a git repository with user.name and user.email set.",
          });
        }
      }
      return out;
    });
  }

  /** Null without gitCommit: a plain directory keeps no history. */
  async lastCommit(): Promise<LastCommit | null> {
    if (!this.gitCommit) return null;
    try {
      const [head, at, ...subject] = (await git(this.root, ["log", "-1", "--format=%H%n%cI%n%s"])).trim().split("\n");
      return head && at ? { head, at, subject: subject.join(" ") } : null;
    } catch {
      return null; // No commit yet.
    }
  }

  // -- Paths ----------------------------------------------------------------

  /** Absolute path inside the root; refuses traversal and any symlink on the way. */
  private async resolveSafe(path: string): Promise<string> {
    const segments = checkPath(path);
    const abs = resolve(this.root, ...segments);
    if (!abs.startsWith(this.root + sep)) throw invalidPath(path, "it resolves outside the memory directory");
    let cursor = this.root;
    for (const segment of segments) {
      cursor = join(cursor, segment);
      const st = await lstatOrNull(cursor);
      if (st === null) break; // The rest does not exist yet.
      if (st.isSymbolicLink()) throw invalidPath(path, "it passes through a symbolic link");
    }
    return abs;
  }

  /** Creates parent directories one at a time, re-checking each for symlinks. */
  private async mkdirSafe(path: string): Promise<void> {
    const segments = checkPath(path).slice(0, -1);
    let cursor = this.root;
    for (const segment of segments) {
      cursor = join(cursor, segment);
      const st = await lstatOrNull(cursor);
      if (st === null) {
        await mkdir(cursor).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "EEXIST") throw err;
        });
        const again = await lstat(cursor);
        if (!again.isDirectory()) throw invalidPath(path, "a parent is not a directory");
      } else if (st.isSymbolicLink()) {
        throw invalidPath(path, "it passes through a symbolic link");
      } else if (!st.isDirectory()) {
        throw invalidPath(path, "a parent is not a directory");
      }
    }
  }

  private async walk(dir: string, prefix: string, includeEvals: boolean, out: StoredFile[], unread: UnreadFile[]): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue; // .git, dotfiles and our temp files
      const rel = prefix + entry.name;
      if (!includeEvals && prefix === "" && entry.name === "evals") continue;
      if (entry.isSymbolicLink()) {
        unread.push({ path: rel, reason: SYMLINK });
        continue;
      }
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        await this.walk(abs, `${rel}/`, includeEvals, out, unread);
      } else if (entry.isFile()) {
        const bytes = await readFile(abs);
        const content = bytes.toString("utf8");
        if (bytes.includes(0)) unread.push({ path: rel, reason: NOT_TEXT }); // Binary, as GitHub would report it.
        else if (!isExact(bytes, content)) unread.push({ path: rel, reason: NOT_UTF8 });
        else out.push({ path: rel, content, version: await gitBlobSha(content) });
      }
    }
  }

  // -- Git ------------------------------------------------------------------

  private async commit(op: CommitOp, path: string, info: CommitInfo): Promise<void> {
    if (!this.gitCommit) return;
    try {
      await git(this.root, ["add", "--all", "--", path]);
      await git(this.root, ["commit", "--quiet", "-m", commitMessage(op, path, info), "--", path]);
    } catch (err) {
      const detail = err instanceof Error ? err.message.split("\n")[0] : String(err);
      throw new MemoryError("UPSTREAM_ERROR", `The change to ${path} was saved but git commit failed: ${detail}`, {
        hint: "Check that the memory directory is a git repository with user.name and user.email set.",
      });
    }
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function invalidPath(path: string, why: string): MemoryError {
  return new MemoryError("INVALID_PATH", `Invalid memory path ${JSON.stringify(path)}: ${why}`, {
    hint: "Use a relative path such as topics/example.md inside the memory directory.",
  });
}

/** Defensive check; full path rules are enforced upstream in core/paths.ts. */
function checkPath(path: string): string[] {
  if (typeof path !== "string" || path.length === 0) throw invalidPath(String(path), "it is empty");
  if (path.includes("..")) throw invalidPath(path, "it contains '..'");
  if (path.startsWith("/") || /^[a-zA-Z]:/.test(path)) throw invalidPath(path, "it is absolute");
  if (path.includes("\\")) throw invalidPath(path, "it contains a backslash");
  if (/\p{Cc}/u.test(path)) throw invalidPath(path, "it contains control characters");
  const segments = path.split("/");
  if (segments.some((s) => s.length === 0 || s === ".")) throw invalidPath(path, "it has an empty segment");
  return segments;
}

async function lstatOrNull(p: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

async function readIfFile(abs: string, path: string): Promise<string | null> {
  const st = await lstatOrNull(abs);
  if (st === null) return null;
  if (st.isSymbolicLink()) throw invalidPath(path, "it is a symbolic link");
  if (!st.isFile()) throw invalidPath(path, "it is not a file");
  const bytes = await readFile(abs);
  const content = bytes.toString("utf8");
  if (bytes.includes(0)) throw unreadError(path, NOT_TEXT);
  if (!isExact(bytes, content)) throw unreadError(path, NOT_UTF8);
  return content;
}

/** The text gives the same bytes back: true unless something in the file was not UTF-8. */
function isExact(bytes: Buffer, content: string): boolean {
  return !content.includes("\uFFFD") || Buffer.from(content, "utf8").equals(bytes);
}

async function atomicWrite(abs: string, content: string): Promise<void> {
  const dir = resolve(abs, "..");
  const tmp = join(dir, `.${randomBytes(8).toString("hex")}.tmp`);
  try {
    await writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
    await rename(tmp, abs);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile("git", args, { cwd, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message));
      else resolvePromise(stdout);
    });
  });
}
