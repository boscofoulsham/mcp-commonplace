import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitOnBranch, defaultExec, preflight, pushAndOpenPr, UsageError, type BranchOptions, type ExecFn } from "../src/cli/git-branch.ts";

const WORDING = { command: "testing", change: "edits" };
let tmp: string;
let clone: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function opts(over: Partial<BranchOptions> = {}): BranchOptions {
  return { base: "main", branch: "work/one", remote: false, wording: WORDING, ...over };
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "git-branch-"));
  clone = join(tmp, "clone");
  await mkdir(clone);
  git(clone, "init", "-q", "-b", "main");
  git(clone, "config", "user.name", "Test");
  git(clone, "config", "user.email", "test@example.com");
  git(clone, "config", "commit.gpgsign", "false");
  await writeFile(join(clone, "a.md"), "one\n");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "first");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("defaultExec", () => {
  it("reports exit code, stdout and stderr instead of throwing", async () => {
    const ok = await defaultExec("git", ["rev-parse", "--is-inside-work-tree"], { cwd: clone });
    expect(ok).toEqual({ code: 0, stdout: "true\n", stderr: "" });
    const bad = await defaultExec("git", ["no-such-subcommand"], { cwd: clone });
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).not.toBe("");
  });

  it("reports a missing program as exit 127", async () => {
    const r = await defaultExec("no-such-program-here", [], { cwd: clone });
    expect(r.code).toBe(127);
  });
});

describe("preflight", () => {
  it("returns the base tip and the branch to go back to", async () => {
    const r = await preflight(defaultExec, clone, opts());
    expect(r).toEqual({ baseSha: git(clone, "rev-parse", "main"), original: "main" });
  });

  it("refuses a folder that is not a git clone", async () => {
    await expect(preflight(defaultExec, tmp, opts())).rejects.toThrow(UsageError);
  });

  it.each(["main", "-x", "has space", "a..b", "@{-1}"])("refuses the branch name %s", async (branch) => {
    await expect(preflight(defaultExec, clone, opts({ branch }))).rejects.toThrow(UsageError);
  });

  it("refuses an existing branch", async () => {
    git(clone, "branch", "work/one");
    await expect(preflight(defaultExec, clone, opts())).rejects.toThrow("already exists");
  });

  it("refuses when HEAD is not the tip of the base", async () => {
    git(clone, "checkout", "-q", "-b", "feature");
    await writeFile(join(clone, "b.md"), "two\n");
    git(clone, "add", ".");
    git(clone, "commit", "-q", "-m", "second");
    await expect(preflight(defaultExec, clone, opts())).rejects.toThrow("is not the tip of main");
  });

  it("refuses a dirty working tree, naming what the pull request would hold", async () => {
    await writeFile(join(clone, "a.md"), "changed\n");
    await expect(preflight(defaultExec, clone, opts())).rejects.toThrow("holds only the edits");
  });

  it("refuses a base that does not exist", async () => {
    await expect(preflight(defaultExec, clone, opts({ base: "trunk" }))).rejects.toThrow("base branch trunk was not found");
  });

  it("uses the wording it is given for the base branch rule", async () => {
    await expect(preflight(defaultExec, clone, opts({ branch: "main" }))).rejects.toThrow("testing never commits there");
  });
});

describe("commitOnBranch", () => {
  it("commits the files on a new branch cut from the base tip and leaves main alone", async () => {
    const checked = await preflight(defaultExec, clone, opts());
    await mkdir(join(clone, "areas"));
    await commitOnBranch(defaultExec, clone, checked, "work/one", [{ path: "a.md", content: "one\ntwo\n" }, { path: "areas/b.md", content: "new\n" }], { title: "Title", body: "Body line" });
    expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("work/one");
    expect(git(clone, "log", "-1", "--format=%s"), "title").toBe("Title");
    expect(git(clone, "log", "-1", "--format=%b")).toBe("Body line");
    expect(git(clone, "diff", "--name-only", "main..work/one").split("\n")).toEqual(["a.md", "areas/b.md"]);
    expect(git(clone, "show", "main:a.md")).toBe("one");
    expect(git(clone, "status", "--porcelain")).toBe("");
  });

  it("creates the folders a new file needs, however deep", async () => {
    const checked = await preflight(defaultExec, clone, opts());
    await commitOnBranch(defaultExec, clone, checked, "work/one", [{ path: "people/new/deep/p.md", content: "hi\n" }], { title: "t", body: "b" });
    expect(git(clone, "diff", "--name-only", "main..work/one")).toBe("people/new/deep/p.md");
    expect(await readFile(join(clone, "people/new/deep/p.md"), "utf8")).toBe("hi\n");
  });

  it.each(["../escape.md", "a/../../escape.md", "/tmp/escape.md"])("refuses the path %s before making a branch", async (path) => {
    const checked = await preflight(defaultExec, clone, opts());
    await expect(commitOnBranch(defaultExec, clone, checked, "work/one", [{ path, content: "x\n" }], { title: "t", body: "b" })).rejects.toThrow(UsageError);
    expect(git(clone, "branch", "--list")).toBe("* main");
    await expect(stat(join(tmp, "escape.md"))).rejects.toThrow();
  });

  it("refuses a folder that is a symlink out of the clone, undoes the branch and creates nothing outside", async () => {
    const outside = join(tmp, "outside");
    await mkdir(outside);
    await symlink(outside, join(clone, "link"));
    git(clone, "add", ".");
    git(clone, "commit", "-q", "-m", "link");
    const checked = await preflight(defaultExec, clone, opts());
    await expect(commitOnBranch(defaultExec, clone, checked, "work/one", [{ path: "link/sub/p.md", content: "x\n" }], { title: "t", body: "b" })).rejects.toThrow("outside the clone");
    await expect(stat(join(outside, "sub"))).rejects.toThrow();
    expect(git(clone, "branch", "--list")).toBe("* main");
  });

  it("removes the folders it made when the commit fails", async () => {
    const checked = await preflight(defaultExec, clone, opts());
    const failing: ExecFn = (cmd, args, o) => (args[0] === "commit" ? Promise.resolve({ code: 1, stdout: "", stderr: "hook refused" }) : defaultExec(cmd, args, o));
    await expect(commitOnBranch(failing, clone, checked, "work/one", [{ path: "people/new/p.md", content: "x\n" }], { title: "t", body: "b" })).rejects.toThrow("hook refused");
    await expect(stat(join(clone, "people"))).rejects.toThrow();
    expect(git(clone, "status", "--porcelain")).toBe("");
  });

  it("treats a path with glob characters literally", async () => {
    const checked = await preflight(defaultExec, clone, opts());
    await writeFile(join(clone, "x1.md"), "keep\n");
    git(clone, "add", ".");
    git(clone, "commit", "-q", "-m", "x1");
    const again = await preflight(defaultExec, clone, opts({ branch: "work/two" }));
    await commitOnBranch(defaultExec, clone, again, "work/two", [{ path: "x*.md", content: "star\n" }], { title: "t", body: "b" });
    expect(git(clone, "diff", "--name-only", "main..work/two")).toBe("x*.md");
    expect(checked.baseSha).not.toBe(again.baseSha);
  });

  it("puts the clone back and deletes the branch when the commit fails", async () => {
    const checked = await preflight(defaultExec, clone, opts());
    const failing: ExecFn = (cmd, args, o) => (args[0] === "commit" ? Promise.resolve({ code: 1, stdout: "", stderr: "hook refused" }) : defaultExec(cmd, args, o));
    await expect(commitOnBranch(failing, clone, checked, "work/one", [{ path: "a.md", content: "changed\n" }], { title: "t", body: "b" })).rejects.toThrow("hook refused");
    expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(clone, "branch", "--list")).toBe("* main");
    expect(await readFile(join(clone, "a.md"), "utf8")).toBe("one\n");
  });
});

describe("pushAndOpenPr", () => {
  it("pushes one explicit refspec and opens the pull request with the body file", async () => {
    const calls: { cmd: string; args: string[] }[] = [];
    const fake: ExecFn = async (cmd, args) => {
      calls.push({ cmd, args });
      return { code: 0, stdout: cmd === "gh" ? "https://github.com/example/memory/pull/3\n" : "", stderr: "" };
    };
    const url = await pushAndOpenPr(fake, clone, { base: "main", branch: "work/one", title: "T", bodyFile: "/tmp/body.md", env: {} });
    expect(url).toBe("https://github.com/example/memory/pull/3");
    expect(calls[0]).toEqual({ cmd: "git", args: ["push", "-u", "origin", "refs/heads/work/one:refs/heads/work/one"] });
    expect(calls[1]).toEqual({ cmd: "gh", args: ["pr", "create", "--base", "main", "--head", "work/one", "--title", "T", "--body-file", "/tmp/body.md"] });
  });

  it("does not open a pull request when the push fails", async () => {
    const calls: string[] = [];
    const fake: ExecFn = async (cmd) => {
      calls.push(cmd);
      return { code: 1, stdout: "", stderr: "denied" };
    };
    await expect(pushAndOpenPr(fake, clone, { base: "main", branch: "b", title: "T", bodyFile: "f", env: {} })).rejects.toThrow("denied");
    expect(calls).toEqual(["git"]);
  });

  it("reports a gh failure", async () => {
    const fake: ExecFn = async (cmd) => (cmd === "gh" ? { code: 1, stdout: "", stderr: "not logged in" } : { code: 0, stdout: "", stderr: "" });
    await expect(pushAndOpenPr(fake, clone, { base: "main", branch: "b", title: "T", bodyFile: "f", env: {} })).rejects.toThrow("gh pr create failed: not logged in");
  });
});
