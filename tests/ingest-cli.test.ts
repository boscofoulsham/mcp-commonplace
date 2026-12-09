import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { INGEST_HELP, MAX_NOTE_BYTES, runIngest, slugOf, type IngestIo } from "../src/cli/ingest.ts";
import { defaultExec, type ExecFn } from "../src/cli/git-branch.ts";
import type { RetrievalDeps, Snapshot } from "../src/core/types.ts";

// The dev fixtures and the benchmark corpus are real, fictional data: a Markdown note with one update, two new facts and one known fact.
const BENCH = fileURLToPath(new URL("../bench", import.meta.url));
const NOTE_SOURCE = join(BENCH, "ingest", "06-product-sync-2026-11-26.md");
const NOW = new Date("2026-12-01T12:00:00Z");
const BRANCH = "ingest/2026-12-01-06-product-sync-2026-11-26";

let tmp: string;
let clone: string;
let note: string;
let out: string;
let err: string;
let ghCalls: { args: string[]; body: string }[];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(dir: string): void {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "memory");
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "commonplace-ingest-"));
  clone = join(tmp, "clone");
  await cp(join(BENCH, "corpus"), clone, { recursive: true });
  initRepo(clone);
  note = join(tmp, "06-product-sync-2026-11-26.md");
  await cp(NOTE_SOURCE, note);
  out = "";
  err = "";
  ghCalls = [];
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** Real git, fake gh: records its arguments and the body file it was given. */
const fakeExec: ExecFn = async (cmd, args, opts) => {
  if (cmd !== "gh") return defaultExec(cmd, args, opts);
  const i = args.indexOf("--body-file");
  ghCalls.push({ args, body: i >= 0 ? await readFile(args[i + 1] ?? "", "utf8") : "" });
  return { code: 0, stdout: "https://github.com/example/memory/pull/9\n", stderr: "" };
};

function io(over: Partial<IngestIo> = {}): IngestIo {
  return { out: (t) => (out += t), err: (t) => (err += t), now: () => NOW, env: {}, exec: fakeExec, ...over };
}

describe("ingest CLI: dry run", () => {
  it("prints the report and changes nothing", async () => {
    const before = git(clone, "rev-parse", "HEAD");
    expect(await runIngest([note, "--dir", clone], io())).toBe(0);
    expect(out).toContain("# What memory would learn from");
    expect(out).toContain("This is a dry run");
    expect(out).not.toContain("This pull request");
    // v2.1 safety: the iOS engineer update is held for review, because the old line also records an accepted offer.
    expect(out).not.toContain("## Updates");
    expect(git(clone, "status", "--porcelain")).toBe("");
    expect(git(clone, "branch", "--list")).toBe("* main");
    expect(git(clone, "rev-parse", "HEAD")).toBe(before);
  });

  it("writes the report to a file with --report instead of printing it", async () => {
    const file = join(tmp, "report.md");
    expect(await runIngest([note, "--dir", clone, "--report", file], io())).toBe(0);
    expect(out).toBe("");
    expect(await readFile(file, "utf8")).toContain("# What memory would learn from");
    expect(err).toContain(`Report written to ${file}`);
  });

  it("works on a folder that is not a git clone", async () => {
    await rm(join(clone, ".git"), { recursive: true });
    expect(await runIngest([note, "--dir", clone], io())).toBe(0);
    expect(out).toContain("## New facts (2)");
  });

  it("prints the help text and exits 0", async () => {
    expect(await runIngest(["--help"], io())).toBe(0);
    expect(out).toBe(INGEST_HELP);
  });

  it("explains, for a founder, the dry run default, the clone, gh and --dense", () => {
    expect(INGEST_HELP).toMatch(/dry run is the default/i);
    expect(INGEST_HELP).toContain("writes nothing");
    expect(INGEST_HELP).toMatch(/git clone of\s+your memory repository/);
    expect(INGEST_HELP).toMatch(/--open-pr[\s\S]*GitHub CLI \(gh\) installed and signed in/);
    expect(INGEST_HELP).toMatch(/--dense[\s\S]*embedding model/);
    expect(INGEST_HELP).not.toContain("\u2014");
  });

  it("does not load the embedder without --dense, and passes the deps to the pipeline with it", async () => {
    let loads = 0;
    let seen: Snapshot | undefined;
    const loadDeps = async (snapshot: Snapshot): Promise<RetrievalDeps> => {
      loads++;
      seen = snapshot;
      return {};
    };
    expect(await runIngest([note, "--dir", clone], io({ loadDeps }))).toBe(0);
    expect(loads).toBe(0);
    expect(await runIngest([note, "--dir", clone, "--dense"], io({ loadDeps }))).toBe(0);
    expect(loads).toBe(1);
    expect(seen?.files.length).toBeGreaterThan(10);
  });

  it("exits 1 when the dense model cannot load", async () => {
    const loadDeps = async (): Promise<RetrievalDeps> => {
      throw new Error("model not installed");
    };
    expect(await runIngest([note, "--dir", clone, "--dense"], io({ loadDeps }))).toBe(1);
    expect(err).toContain("model not installed");
  });
});

describe("ingest CLI: --apply", () => {
  it("commits the edits to a new branch, names the source in the message and leaves main alone", async () => {
    const baseBefore = git(clone, "rev-parse", "main");
    expect(await runIngest([note, "--dir", clone, "--apply"], io())).toBe(0);
    expect(git(clone, "rev-parse", "main")).toBe(baseBefore);
    expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe(BRANCH);
    expect(git(clone, "status", "--porcelain")).toBe("");
    expect(git(clone, "diff", "--name-only", `main..${BRANCH}`).split("\n")).toEqual(["projects/app-v2-launch/profile.md"]);
    const subject = git(clone, "log", "-1", "--format=%s", BRANCH);
    expect(subject).toMatch(/^Ingest note\/06-product-sync-2026-11-26\S*: 2 edits in 1 file/);
    const profile = await readFile(join(clone, "projects/app-v2-launch/profile.md"), "utf8");
    expect(profile).toContain("src:note/06-product-sync-2026-11-26");
    expect(out).toContain("This pull request adds 2 new lines.");
    expect(err).toContain(`to branch ${BRANCH}`);
  });

  it("honours --branch, --base and --actor", async () => {
    git(clone, "branch", "-m", "trunk");
    expect(await runIngest([note, "--dir", clone, "--apply", "--branch", "notes/test", "--base", "trunk", "--actor", "granola-bot"], io())).toBe(0);
    expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("notes/test");
    expect(await readFile(join(clone, "projects/app-v2-launch/profile.md"), "utf8")).toContain("by:granola-bot");
  });

  it("makes no branch when the note changes nothing", async () => {
    const quiet = join(tmp, "chat-2026-11-30.txt");
    await writeFile(quiet, "Me: Morning.\nThem: Morning, lovely weather.\n");
    expect(await runIngest([quiet, "--dir", clone, "--apply"], io())).toBe(0);
    expect(err).toContain("Nothing to change automatically");
    expect(out).toContain("This is a dry run");
    expect(git(clone, "branch", "--list")).toBe("* main");
  });

  it("refuses a dirty tree, an existing branch and committing to the base branch, making no branch", async () => {
    await writeFile(join(clone, "areas/hiring.md"), "local edit\n");
    expect(await runIngest([note, "--dir", clone, "--apply"], io())).toBe(2);
    expect(err).toContain("uncommitted changes");
    git(clone, "checkout", "--", ".");
    git(clone, "branch", BRANCH);
    err = "";
    expect(await runIngest([note, "--dir", clone, "--apply"], io())).toBe(2);
    expect(err).toContain(`branch ${BRANCH} already exists`);
    err = "";
    expect(await runIngest([note, "--dir", clone, "--apply", "--branch", "main"], io())).toBe(2);
    expect(err).toContain("must not be the base branch");
    expect(git(clone, "branch", "--list").split("\n").length).toBe(2);
  });

  it("refuses when HEAD is not the tip of the base", async () => {
    git(clone, "checkout", "-q", "-b", "feature");
    await writeFile(join(clone, "scratch.md"), "x\n");
    git(clone, "add", ".");
    git(clone, "commit", "-q", "-m", "other");
    expect(await runIngest([note, "--dir", clone, "--apply"], io())).toBe(1);
    expect(err).toContain("is not the tip of main");
  });

  it("refuses a folder that is not a git clone", async () => {
    await rm(join(clone, ".git"), { recursive: true });
    expect(await runIngest([note, "--dir", clone, "--apply"], io())).toBe(2);
    expect(err).toContain("not a git clone");
  });

  it("exits 1 and leaves the clone as it was when the commit fails", async () => {
    const failing: ExecFn = (cmd, args, opts) => (args[0] === "commit" ? Promise.resolve({ code: 1, stdout: "", stderr: "hook refused" }) : fakeExec(cmd, args, opts));
    expect(await runIngest([note, "--dir", clone, "--apply"], io({ exec: failing }))).toBe(1);
    expect(err).toContain("hook refused");
    expect(git(clone, "branch", "--list")).toBe("* main");
    expect(git(clone, "status", "--porcelain")).toBe("");
  });
});

describe("ingest CLI: --open-pr", () => {
  let remote: string;

  beforeEach(() => {
    remote = join(tmp, "remote.git");
    git(tmp, "init", "-q", "--bare", "-b", "main", remote);
    git(clone, "remote", "add", "origin", remote);
    git(clone, "push", "-q", "-u", "origin", "main");
  });

  it("pushes the branch and opens a pull request whose body is the report", async () => {
    expect(await runIngest([note, "--dir", clone, "--open-pr"], io())).toBe(0);
    expect(git(remote, "branch", "--list")).toContain(BRANCH);
    expect(ghCalls).toHaveLength(1);
    const args = ghCalls[0]?.args ?? [];
    expect(args.slice(0, 2)).toEqual(["pr", "create"]);
    expect(args[args.indexOf("--head") + 1]).toBe(BRANCH);
    expect(args[args.indexOf("--base") + 1]).toBe("main");
    expect(ghCalls[0]?.body).toContain("This pull request adds 2 new lines.");
    expect(out).toBe("https://github.com/example/memory/pull/9\n");
    // The temporary body file is gone afterwards.
    await expect(stat(args[args.indexOf("--body-file") + 1] ?? "")).rejects.toThrow();
  });

  it("uses the --report file as the body when one is given", async () => {
    const file = join(tmp, "report.md");
    expect(await runIngest([note, "--dir", clone, "--open-pr", "--report", file], io())).toBe(0);
    expect(ghCalls[0]?.args).toContain(file);
    expect((await stat(file)).isFile()).toBe(true);
  });

  it("exits 1 when gh fails, after the branch is committed locally", async () => {
    const noGh: ExecFn = async (cmd, args, opts) => (cmd === "gh" ? { code: 1, stdout: "", stderr: "not logged in" } : defaultExec(cmd, args, opts));
    expect(await runIngest([note, "--dir", clone, "--open-pr"], io({ exec: noGh }))).toBe(1);
    expect(err).toContain("gh pr create failed: not logged in");
  });

  it("refuses a branch that already exists on origin", async () => {
    git(clone, "push", "-q", "origin", `main:refs/heads/${BRANCH}`);
    expect(await runIngest([note, "--dir", clone, "--open-pr"], io())).toBe(2);
    expect(err).toContain("already exists on origin");
    expect(ghCalls).toHaveLength(0);
  });
});

describe("ingest CLI: usage and failures", () => {
  it.each([
    ["no notes file", ["--dir", "x"], "exactly one <notes-file>"],
    ["two notes files", ["a.md", "b.md", "--dir", "x"], "exactly one <notes-file>"],
    ["no --dir", ["a.md"], "needs --dir"],
    ["an unknown flag", ["a.md", "--dir", "x", "--nope"], "nope"],
  ])("exits 2 for %s", async (_name, args, message) => {
    expect(await runIngest(args, io())).toBe(2);
    expect(err).toContain(message);
    expect(err).toContain("Run with --help");
  });

  it("exits 2 when the notes file cannot be read", async () => {
    expect(await runIngest([join(tmp, "missing.md"), "--dir", clone], io())).toBe(2);
    expect(err).toContain("cannot read the notes file");
  });

  it("exits 2 for a notes file over the size cap and 0 for one at it", async () => {
    const big = join(tmp, "2026-11-30-big.md");
    await writeFile(big, "x".repeat(MAX_NOTE_BYTES + 1));
    expect(await runIngest([big, "--dir", clone], io())).toBe(2);
    expect(err).toContain("up to 1048576 bytes");
    await writeFile(big, `# Big note\n\n${"- filler line without any facts\n".repeat(30000)}`.slice(0, MAX_NOTE_BYTES));
    err = "";
    expect(await runIngest([big, "--dir", clone], io())).toBe(0);
  });

  it("exits 1 with the parser's message for a note it cannot read", async () => {
    const empty = join(tmp, "empty.md");
    await writeFile(empty, "");
    expect(await runIngest([empty, "--dir", clone], io())).toBe(1);
    expect(err).toContain("The note is empty.");
  });

  it("exits 1 when the clone folder does not exist", async () => {
    expect(await runIngest([note, "--dir", join(tmp, "nowhere")], io())).toBe(1);
    expect(err).toContain("error:");
  });
});

describe("slugOf", () => {
  it.each([
    ["/notes/06-Product Sync.md", "06-product-sync"],
    ["a.b.c.json", "a-b-c"],
    ["___.md", "note"],
    ["x".repeat(100) + ".md", "x".repeat(60)],
  ])("turns %s into %s", (file, slug) => {
    expect(slugOf(file)).toBe(slug);
  });
});
