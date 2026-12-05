import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryError, type CommitInfo } from "../src/core/types.ts";
import { FsStore } from "../src/store/fs.ts";
import { gitBlobSha } from "../src/store/memory.ts";

const info: CommitInfo = { tool: "memory_write", actor: { client: "claude-code", user: "octocat", clientInfo: "Claude Code" } };

function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const GIT = hasGit();

/** Git with no user or system config, so signing hooks and the like cannot interfere. */
function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.test",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.test",
    },
  });
}

async function caught(p: Promise<unknown>): Promise<MemoryError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(MemoryError);
    return err as MemoryError;
  }
  throw new Error("expected a rejection");
}

let base: string;
let root: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "commonplace-fs-"));
  root = join(base, "memory");
  await mkdir(root);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("FsStore", () => {
  it("creates, reads, updates and deletes with version checks", async () => {
    const s = new FsStore({ root });
    const a = await s.put("projects/demo/areas/x.md", "- [stated] one\n", null, info);
    expect(await readFile(join(root, "projects/demo/areas/x.md"), "utf8")).toBe("- [stated] one\n");
    expect(await s.get("projects/demo/areas/x.md")).toEqual(a);
    expect(await s.get("topics/none.md")).toBeNull();

    const exists = await caught(s.put("projects/demo/areas/x.md", "y\n", null, info));
    expect(exists.code).toBe("ALREADY_EXISTS");
    expect(exists.details).toEqual({ current: a.version });
    const stale = await caught(s.put("projects/demo/areas/x.md", "y\n", "0".repeat(40), info));
    expect(stale.code).toBe("VERSION_CONFLICT");
    expect(stale.details).toEqual({ current: a.version });
    expect((await caught(s.put("topics/none.md", "y\n", "0".repeat(40), info))).code).toBe("NOT_FOUND");

    const b = await s.put("projects/demo/areas/x.md", "- [stated] two\n", a.version, info);
    expect((await caught(s.delete("projects/demo/areas/x.md", a.version, info))).code).toBe("VERSION_CONFLICT");
    await s.delete("projects/demo/areas/x.md", b.version, info);
    expect(await s.get("projects/demo/areas/x.md")).toBeNull();
    expect((await caught(s.delete("projects/demo/areas/x.md", b.version, info))).code).toBe("NOT_FOUND");
  });

  it("uses Git blob SHAs as versions", async () => {
    const s = new FsStore({ root });
    const text = "- [stated] naïve café \u{1F98A}\n";
    const saved = await s.put("topics/unicode.md", text, null, info);
    expect(saved.version).toBe(await gitBlobSha(text));
    if (GIT) {
      expect(git(root, ["hash-object", "topics/unicode.md"]).trim()).toBe(saved.version);
    }
  });

  it.each([
    "../outside.md",
    "topics/../../outside.md",
    "/etc/passwd",
    "topics\\x.md",
    "topics//x.md",
    "./topics/x.md",
    "",
    "C:/x.md",
    "topics/x\u0000.md",
  ])("refuses the path %j", async (bad) => {
    const s = new FsStore({ root });
    expect((await caught(s.get(bad))).code).toBe("INVALID_PATH");
    expect((await caught(s.put(bad, "x\n", null, info))).code).toBe("INVALID_PATH");
    expect((await caught(s.delete(bad, "x", info))).code).toBe("INVALID_PATH");
    expect(await readdir(base)).toEqual(["memory"]);
  });

  it("refuses to read or write through symlinks", async () => {
    const outside = join(base, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "secret.md"), "secret\n");
    await symlink(outside, join(root, "topics"));
    await mkdir(join(root, "people"));
    await symlink(join(outside, "secret.md"), join(root, "people", "link.md"));

    const s = new FsStore({ root });
    expect((await caught(s.get("topics/secret.md"))).code).toBe("INVALID_PATH");
    expect((await caught(s.put("topics/new.md", "x\n", null, info))).code).toBe("INVALID_PATH");
    expect((await caught(s.get("people/link.md"))).code).toBe("INVALID_PATH");
    expect((await caught(s.put("people/link.md", "x\n", await gitBlobSha("secret\n"), info))).code).toBe("INVALID_PATH");
    expect((await caught(s.delete("people/link.md", await gitBlobSha("secret\n"), info))).code).toBe("INVALID_PATH");
    expect(await readdir(outside)).toEqual(["secret.md"]);
    expect(await readFile(join(outside, "secret.md"), "utf8")).toBe("secret\n");
    expect((await s.snapshot()).files).toEqual([]);
  });

  it("writes atomically and leaves no temporary files", async () => {
    const s = new FsStore({ root });
    const first = await s.put("topics/a.md", "one\n", null, info);
    await s.put("topics/a.md", "two\n".repeat(10_000), first.version, info);
    expect(await readdir(join(root, "topics"))).toEqual(["a.md"]);
    expect(await readFile(join(root, "topics/a.md"), "utf8")).toBe("two\n".repeat(10_000));
  });

  it("serialises concurrent writes so only one stale writer wins", async () => {
    const s = new FsStore({ root });
    const v = (await s.put("topics/a.md", "base\n", null, info)).version;
    const results = await Promise.allSettled([
      s.put("topics/a.md", "left\n", v, info),
      s.put("topics/a.md", "right\n", v, info),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason.code).toBe("VERSION_CONFLICT");
  });

  it("snapshots the tree, ignoring .git, dotfiles, binaries and evals by default", async () => {
    await mkdir(join(root, ".git"), { recursive: true });
    await writeFile(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(root, ".hidden.md"), "x\n");
    await mkdir(join(root, "evals/handbacks"), { recursive: true });
    await writeFile(join(root, "evals/handbacks/2026-12.jsonl"), "{}\n");
    await mkdir(join(root, "assets"));
    await writeFile(join(root, "assets/logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    const s = new FsStore({ root });
    await s.put("profile.md", "- [stated] p\n", null, info);
    await s.put("areas/snoozly.md", "- [stated] m\n", null, info);

    const snap = await s.snapshot();
    expect(snap.files.map((f) => f.path)).toEqual(["areas/snoozly.md", "profile.md"]);
    expect(snap.files[1]!.version).toBe(await gitBlobSha("- [stated] p\n"));
    expect(snap.head).toMatch(/^[0-9a-f]{40}$/);
    const withEvals = await s.snapshot({ includeEvals: true });
    expect(withEvals.files.map((f) => f.path)).toContain("evals/handbacks/2026-12.jsonl");
    expect(withEvals.head).not.toBe(snap.head);
  });

  it.skipIf(!GIT)("commits each write with audit trailers when gitCommit is on", async () => {
    git(root, ["init", "--quiet", "--initial-branch=main"]);
    git(root, ["config", "user.name", "Memory Test"]);
    git(root, ["config", "user.email", "memory-test@example.test"]);
    git(root, ["config", "commit.gpgsign", "false"]);
    await writeFile(join(root, "unrelated.md"), "do not commit me\n");

    const s = new FsStore({ root, gitCommit: true });
    const a = await s.put("topics/agent-lessons.md", "- [observed] one\n", null, { ...info, tool: "memory_append" });
    const b = await s.put("topics/agent-lessons.md", "- [observed] two\n", a.version, info);
    await s.delete("topics/agent-lessons.md", b.version, { ...info, tool: "memory_delete" });

    const log = git(root, ["log", "--format=%B%x00"]).split("\0").map((m) => m.trim()).filter(Boolean);
    expect(log).toHaveLength(3);
    expect(log[2]).toBe(
      "memory: memory_append topics/agent-lessons.md\n\n" +
        "Memory-Client: claude-code\nMemory-User: octocat\nMemory-Tool: memory_append\nMemory-Client-Info: Claude Code",
    );
    expect(log[0]!.split("\n")[0]).toBe("memory: memory_delete topics/agent-lessons.md");
    const trailers = git(root, ["log", "-1", "--skip=1", "--format=%(trailers:key=Memory-Client,valueonly)"]).trim();
    expect(trailers).toBe("claude-code");
    // Only the memory file was committed; the unrelated file stays untracked.
    expect(git(root, ["status", "--porcelain"]).trim()).toBe("?? unrelated.md");
  });

  it.skipIf(!GIT)("reports a failed commit as UPSTREAM_ERROR", async () => {
    const s = new FsStore({ root, gitCommit: true }); // Not a git repository.
    const err = await caught(s.put("topics/a.md", "x\n", null, info));
    expect(err.code).toBe("UPSTREAM_ERROR");
  });
});
