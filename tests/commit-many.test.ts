// MemoryStore.commitMany (several changes in one commit, only on the expected head) for the in-memory,
// filesystem and GitHub stores. The GitHub store uses one createCommitOnBranch mutation. Synthetic values only.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryError, type CommitInfo } from "../src/core/types.ts";
import { FsStore } from "../src/store/fs.ts";
import { COMMIT_MUTATION, GitHubStore, base64ToUtf8 } from "../src/store/github.ts";
import { gitBlobSha, InMemoryStore } from "../src/store/memory.ts";

const info: CommitInfo = { tool: "memory_save_document", actor: { client: "claude-code", user: "octocat" } };

async function caught(p: Promise<unknown>): Promise<MemoryError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(MemoryError);
    return err as MemoryError;
  }
  throw new Error("expected a rejection");
}

describe("InMemoryStore.commitMany", () => {
  it("applies creates, updates and deletes together on the expected head, and refuses a stale head", async () => {
    const store = new InMemoryStore();
    await store.seed({ "docs/a/index.md": "old", "docs/a/part-002.md": "gone" });
    const head = (await store.snapshot()).head;
    const out = await store.commitMany(
      [
        { path: "docs/a/index.md", content: "new" },
        { path: "docs/a/part-001.md", content: "one" },
        { path: "docs/a/part-002.md", content: null },
      ],
      head,
      info,
      "docs/a",
    );
    expect(out.map((f) => f.path)).toEqual(["docs/a/index.md", "docs/a/part-001.md"]);
    expect(out[0]!.version).toBe(await gitBlobSha("new"));
    expect((await store.snapshot()).files.map((f) => f.path)).toEqual(["docs/a/index.md", "docs/a/part-001.md"]);
    expect(store.commits).toEqual([{ op: "commit", path: "docs/a", info }]);
    // Only document files: a multi-file commit cannot write a memory file or an eval log.
    for (const path of ["profile.md", "evals/handbacks/2026-12.jsonl", "files/x.md"]) {
      expect((await caught(store.commitMany([{ path, content: "x" }], (await store.snapshot()).head, info, "x"))).code).toBe("INVALID_PATH");
    }
    expect((await caught(store.commitMany([{ path: "docs/a/index.md", content: "x" }], head, info, "docs/a"))).code).toBe("VERSION_CONFLICT");
    expect((await store.get("docs/a/index.md"))!.content).toBe("new");
  });
});

function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("FsStore.commitMany", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "commonplace-many-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("writes and deletes every file on the expected head, and refuses a stale head before touching anything", async () => {
    const s = new FsStore({ root });
    const first = await s.commitMany([{ path: "docs/a/index.md", content: "v1" }, { path: "docs/a/part-001.md", content: "p" }], (await s.snapshot()).head, info, "docs/a");
    expect(first).toHaveLength(2);
    const head = (await s.snapshot()).head;
    await s.commitMany([{ path: "docs/a/index.md", content: "v2" }, { path: "docs/a/part-001.md", content: null }], head, info, "docs/a");
    expect(await readFile(join(root, "docs/a/index.md"), "utf8")).toBe("v2");
    expect((await s.snapshot()).files.map((f) => f.path)).toEqual(["docs/a/index.md"]);
    expect((await caught(s.commitMany([{ path: "docs/a/index.md", content: "v3" }], head, info, "docs/a"))).code).toBe("VERSION_CONFLICT");
    expect(await readFile(join(root, "docs/a/index.md"), "utf8")).toBe("v2");
    expect((await caught(s.commitMany([{ path: "../escape.md", content: "x" }], (await s.snapshot()).head, info, "x"))).code).toBe("INVALID_PATH");
    expect((await caught(s.commitMany([{ path: "profile.md", content: "x" }], (await s.snapshot()).head, info, "x"))).code).toBe("INVALID_PATH");
  });

  it("puts every file back when a write fails part-way", async () => {
    const s = new FsStore({ root });
    await s.commitMany([{ path: "docs/a/index.md", content: "v1" }, { path: "docs/a/part-002.md", content: "old" }], (await s.snapshot()).head, info, "docs/a");
    // A folder where a part should go makes the last write fail, whatever user runs the test.
    await mkdir(join(root, "docs/a/part-003.md"), { recursive: true });
    const changes = [{ path: "docs/a/part-001.md", content: "new" }, { path: "docs/a/index.md", content: "v2" }, { path: "docs/a/part-002.md", content: null }, { path: "docs/a/part-003.md", content: "new" }];
    const err = await s.commitMany(changes, (await s.snapshot()).head, info, "docs/a").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((await s.snapshot()).files.map((f) => [f.path, f.content])).toEqual([["docs/a/index.md", "v1"], ["docs/a/part-002.md", "old"]]);
  });

  it.skipIf(!gitAvailable())("makes one git commit for all the changes", async () => {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const g = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env });
    g(["init", "--quiet", "--initial-branch=main"]);
    g(["config", "user.name", "Memory Test"]);
    g(["config", "user.email", "memory-test@example.test"]);
    g(["config", "commit.gpgsign", "false"]);
    const s = new FsStore({ root, gitCommit: true });
    await s.commitMany([{ path: "docs/a/index.md", content: "i" }, { path: "docs/a/part-001.md", content: "p" }], (await s.snapshot()).head, info, "docs/a");
    const log = g(["log", "--format=%s"]).trim().split("\n");
    expect(log).toEqual(["memory: memory_save_document docs/a"]);
    expect(g(["show", "--name-only", "--format=", "HEAD"]).trim().split("\n").sort()).toEqual(["docs/a/index.md", "docs/a/part-001.md"]);
  });
});

describe("GitHubStore.commitMany", () => {
  // Synthetic token: never a real credential.
  const TOKEN = ["github", "pat", "SYNTHETIC", "commit", "many"].join("_");
  const calls: Array<{ url: string; body: { query: string; variables: { input: Record<string, unknown> } } }> = [];
  const store = (respond: () => Response) =>
    new GitHubStore({
      owner: "alice",
      repo: "memory",
      token: TOKEN,
      apiBase: "https://api.example.test",
      sleep: async () => {},
      fetch: async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return respond();
      },
    });
  beforeEach(() => {
    calls.length = 0;
  });

  it("sends one createCommitOnBranch with every addition and deletion on the expected head", async () => {
    const s = store(() => Response.json({ data: { createCommitOnBranch: { commit: { oid: "abc" } } } }));
    const out = await s.commitMany(
      [
        { path: "docs/a/index.md", content: "índex" },
        { path: "docs/a/part-002.md", content: null },
      ],
      "head123",
      info,
      "docs/a",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.example.test/graphql");
    expect(calls[0]!.body.query).toBe(COMMIT_MUTATION);
    const input = calls[0]!.body.variables.input as {
      branch: unknown;
      expectedHeadOid: string;
      message: { headline: string; body: string };
      fileChanges: { additions: Array<{ path: string; contents: string }>; deletions: Array<{ path: string }> };
    };
    expect(input.branch).toEqual({ repositoryNameWithOwner: "alice/memory", branchName: "main" });
    expect(input.expectedHeadOid).toBe("head123");
    expect(input.message.headline).toBe("memory: memory_save_document docs/a");
    expect(input.message.body).toContain("Memory-Client: claude-code");
    expect(input.fileChanges.additions.map((a) => [a.path, base64ToUtf8(a.contents)])).toEqual([["docs/a/index.md", "índex"]]);
    expect(input.fileChanges.deletions).toEqual([{ path: "docs/a/part-002.md" }]);
    expect(out).toEqual([{ path: "docs/a/index.md", content: "índex", version: await gitBlobSha("índex") }]);
  });

  it("maps a moved branch to VERSION_CONFLICT and other GraphQL errors to UPSTREAM_ERROR, without the token", async () => {
    const stale = store(() => Response.json({ errors: [{ type: "STALE_DATA", message: 'Expected branch to point to "head123" but it did not.' }] }));
    expect((await caught(stale.commitMany([{ path: "docs/a/index.md", content: "x" }], "head123", info, "docs/a"))).code).toBe("VERSION_CONFLICT");
    const broken = store(() => Response.json({ errors: [{ type: "UNPROCESSABLE", message: `bad ${TOKEN}` }] }));
    const err = await caught(broken.commitMany([{ path: "docs/a/index.md", content: "x" }], "h", info, "docs/a"));
    expect(err.code).toBe("UPSTREAM_ERROR");
    expect(err.message).not.toContain(TOKEN);
    const unconfirmed = store(() => Response.json({ data: { createCommitOnBranch: null } }));
    expect((await caught(unconfirmed.commitMany([{ path: "docs/a/index.md", content: "x" }], "h", info, "docs/a"))).code).toBe("UPSTREAM_ERROR");
    expect((await caught(unconfirmed.commitMany([{ path: "../x.md", content: "x" }], "h", info, "x"))).code).toBe("INVALID_PATH");
    expect((await caught(unconfirmed.commitMany([{ path: "preferences.md", content: "x" }], "h", info, "x"))).code).toBe("INVALID_PATH");
  });
});
