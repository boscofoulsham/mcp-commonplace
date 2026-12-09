import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultExec, runConsolidate, type ConsolidateIo, type ExecFn } from "../src/cli/consolidate.ts";
import { FakeEmbedder, NOW } from "./fixtures/consolidate/helpers.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/consolidate/repo", import.meta.url));
const EXPECTED_PR = fileURLToPath(new URL("./fixtures/consolidate/expected-report.md", import.meta.url));
const EXPECTED_DRY = fileURLToPath(new URL("./fixtures/consolidate/expected-report-dry-run.md", import.meta.url));
const BRANCH = "consolidate/2026-12-09";

let tmp: string;
let clone: string;
let out: string;
let err: string;
let ghCalls: { args: string[]; body: string }[];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "commonplace-consolidate-"));
  clone = join(tmp, "clone");
  await cp(FIXTURE, clone, { recursive: true });
  git(clone, "init", "-q", "-b", "main");
  git(clone, "config", "user.name", "Test");
  git(clone, "config", "user.email", "test@example.com");
  git(clone, "config", "commit.gpgsign", "false");
  git(clone, "add", ".");
  git(clone, "commit", "-q", "-m", "memory");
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
  return { code: 0, stdout: "https://github.com/example/memory/pull/7\n", stderr: "" };
};

function io(over: Partial<ConsolidateIo> = {}): ConsolidateIo {
  return { out: (t) => (out += t), err: (t) => (err += t), now: () => NOW, env: {}, exec: fakeExec, ...over };
}

describe("consolidate CLI: dry run", () => {
  it("prints the report and changes nothing", async () => {
    const before = git(clone, "rev-parse", "HEAD");
    expect(await runConsolidate(["--dir", clone], io())).toBe(0);
    expect(out).toContain(`(as of commit ${before.slice(0, 7)})`);
    expect(out).toContain("With --apply, a new branch would change 4 lines in 1 file.");
    expect(out).not.toContain("This pull request");
    expect(out).toContain("## Duplicates");
    expect(git(clone, "status", "--porcelain")).toBe("");
    expect(git(clone, "branch", "--list")).toBe("* main");
    expect(git(clone, "rev-parse", "HEAD")).toBe(before);
  });

  it("writes the report to a file with --report instead of printing it", async () => {
    const file = join(tmp, "report.md");
    expect(await runConsolidate(["--dir", clone, "--report", file], io())).toBe(0);
    expect(out).toBe("");
    const expected = (await readFile(EXPECTED_DRY, "utf8")).replace("f0f90f0", git(clone, "rev-parse", "HEAD").slice(0, 7));
    expect(await readFile(file, "utf8")).toBe(expected);
    expect(err).toContain(`Report written to ${file}`);
  });

  it("exits 1 on findings only with --fail-on-findings", async () => {
    expect(await runConsolidate(["--dir", clone], io())).toBe(0);
    expect(await runConsolidate(["--dir", clone, "--fail-on-findings"], io())).toBe(1);
  });

  it("exits 0 with --fail-on-findings when there is nothing to report", async () => {
    await rm(join(clone, "areas"), { recursive: true });
    await rm(join(clone, "topics"), { recursive: true });
    expect(await runConsolidate(["--dir", clone, "--fail-on-findings"], io())).toBe(0);
    expect(out).toContain("Nothing needs attention.");
  });

  it("works on a folder that is not a git clone", async () => {
    await rm(join(clone, ".git"), { recursive: true });
    expect(await runConsolidate(["--dir", clone], io())).toBe(0);
    expect(out).toContain("I checked 5 files and 15 current facts.\n");
    expect(out).not.toContain("as of commit");
  });
});

describe("consolidate CLI: --apply", () => {
  it("commits the edits to a new branch and leaves the base branch untouched", async () => {
    const baseBefore = git(clone, "rev-parse", "main");
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(0);
    expect(git(clone, "rev-parse", "main")).toBe(baseBefore);
    expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe(BRANCH);
    expect(git(clone, "status", "--porcelain")).toBe("");
    expect(git(clone, "diff", "--name-only", `main..${BRANCH}`)).toBe("areas/snoozly.md");
    expect(git(clone, "log", "-1", "--format=%s", BRANCH)).toBe("Memory tidy-up 2026-12-09: 4 lines in 1 file");
    expect(git(clone, "log", "-1", "--format=%b", BRANCH)).toContain("areas/snoozly.md:8 removed as a copy of areas/snoozly.md:9");
    const snoozly = await readFile(join(clone, "areas/snoozly.md"), "utf8");
    expect(snoozly).toContain("until:2026-12-01 superseded_by:L741d351d");
    // The report goes to stdout so a person sees what was committed.
    expect(out).toContain("# Memory tidy-up, 9 December 2026");
    expect(out).toContain("This pull request changes 4 lines in 1 file.");
    expect(err).toContain(`to branch ${BRANCH}`);
  });

  it("honours --branch and --base", async () => {
    expect(await runConsolidate(["--dir", clone, "--apply", "--branch", "tidy/test", "--base", "main"], io())).toBe(0);
    expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("tidy/test");
  });

  it("refuses when the working tree is dirty and makes no branch", async () => {
    await writeFile(join(clone, "areas/pricing.md"), "local edit\n", "utf8");
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(2);
    expect(err).toContain("uncommitted changes");
    expect(git(clone, "branch", "--list")).toBe("* main");
  });

  it("refuses when untracked files are present", async () => {
    await writeFile(join(clone, "areas/new.md"), "x\n", "utf8");
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(2);
    expect(git(clone, "branch", "--list")).toBe("* main");
  });

  it("refuses to commit to the base branch", async () => {
    expect(await runConsolidate(["--dir", clone, "--apply", "--branch", "main"], io())).toBe(2);
    expect(err).toContain("must not be the base branch");
    expect(await runConsolidate(["--dir", clone, "--apply", "--base", BRANCH], io())).toBe(2);
    expect(git(clone, "branch", "--list")).toBe("* main");
  });

  it("refuses to reuse an existing branch", async () => {
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(0);
    git(clone, "checkout", "-q", "main");
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(2);
    expect(err).toContain(`branch ${BRANCH} already exists`);
  });

  it("refuses when the folder is not a git clone", async () => {
    await rm(join(clone, ".git"), { recursive: true });
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(2);
    expect(err).toContain("not a git clone");
  });

  it("makes no branch when there is nothing to change", async () => {
    await rm(join(clone, "areas/snoozly.md"));
    git(clone, "commit", "-q", "-am", "remove");
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(0);
    expect(err).toContain("Nothing to change automatically");
    expect(git(clone, "branch", "--list")).toBe("* main");
  });

  it("says in the commit message that no model was used", async () => {
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(0);
    expect(git(clone, "log", "-1", "--format=%b", BRANCH)).toContain(
      "Proposed by mcp-commonplace consolidate. No AI model was used: every finding comes from comparing the text. Review before merging.",
    );
  });

  it("names the embedding model in the commit message and the report on a --dense run", async () => {
    const loadEmbedder = async () => new FakeEmbedder();
    expect(await runConsolidate(["--dir", clone, "--apply", "--dense"], io({ loadEmbedder }))).toBe(0);
    const note = "The embedding model `fake-bag-of-words` was used only to compare lines for similar meaning, never to write text.";
    const body = git(clone, "log", "-1", "--format=%b", BRANCH);
    expect(body).toContain(note);
    expect(body).not.toContain("No AI model");
    expect(out).toContain(note);
    expect(out).not.toContain("No AI model");
  });

  it("refuses when HEAD is on another branch with an extra commit, and makes no branch", async () => {
    const mainBefore = git(clone, "rev-parse", "main");
    git(clone, "checkout", "-q", "-b", "feature");
    await writeFile(join(clone, "areas/pricing.md"), `${await readFile(join(clone, "areas/pricing.md"), "utf8")}- [stated] Unreviewed work in progress.\n`, "utf8");
    git(clone, "commit", "-q", "-am", "work in progress");
    const feature = git(clone, "rev-parse", "HEAD");
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(1);
    expect(err).toContain(`HEAD (${feature.slice(0, 7)}) is not the tip of main (${mainBefore.slice(0, 7)}), so the pull request would carry other commits.`);
    expect(err).toContain("git checkout main");
    expect(out).toBe("");
    expect(git(clone, "branch", "--list")).toBe("* feature\n  main");
    expect(git(clone, "rev-parse", "HEAD")).toBe(feature);
    expect(git(clone, "rev-parse", "main")).toBe(mainBefore);
    // On main the same run works, and the new branch holds only the tidy-up.
    git(clone, "checkout", "-q", "main");
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(0);
    expect(git(clone, "rev-list", "--count", `main..${BRANCH}`)).toBe("1");
    expect(git(clone, "rev-parse", `${BRANCH}~1`)).toBe(mainBefore);
  });

  it("cuts the branch from the base tip when HEAD is detached there", async () => {
    const mainBefore = git(clone, "rev-parse", "main");
    git(clone, "checkout", "-q", "--detach", "main");
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(0);
    expect(git(clone, "rev-parse", `${BRANCH}~1`)).toBe(mainBefore);
  });

  it("puts a detached clone back on its commit if the commit fails", async () => {
    const mainBefore = git(clone, "rev-parse", "main");
    git(clone, "checkout", "-q", "--detach", "main");
    const failingCommit: ExecFn = (cmd, args, opts) =>
      cmd === "git" && args[0] === "commit" ? Promise.resolve({ code: 1, stdout: "", stderr: "hook refused" }) : fakeExec(cmd, args, opts);
    expect(await runConsolidate(["--dir", clone, "--apply"], io({ exec: failingCommit }))).toBe(1);
    expect(git(clone, "rev-parse", "HEAD")).toBe(mainBefore);
    expect(git(clone, "branch", "--list")).toContain("  main");
    expect(git(clone, "branch", "--list")).not.toContain(BRANCH);
  });

  it("refuses a base branch that exists neither here nor on origin", async () => {
    expect(await runConsolidate(["--dir", clone, "--apply", "--base", "trunk"], io())).toBe(1);
    expect(err).toContain("the base branch trunk was not found here or as origin/trunk");
    expect(git(clone, "branch", "--list")).toBe("* main");
  });

  it("puts the clone back if the commit fails", async () => {
    const failingCommit: ExecFn = (cmd, args, opts) =>
      cmd === "git" && args[0] === "commit" ? Promise.resolve({ code: 1, stdout: "", stderr: "hook refused" }) : fakeExec(cmd, args, opts);
    expect(await runConsolidate(["--dir", clone, "--apply"], io({ exec: failingCommit }))).toBe(1);
    expect(err).toContain("hook refused");
    expect(git(clone, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(clone, "branch", "--list")).toBe("* main");
    expect(git(clone, "status", "--porcelain")).toBe("");
  });
});

describe("consolidate CLI: --open-pr", () => {
  async function addRemote(): Promise<string> {
    const remote = join(tmp, "remote.git");
    git(tmp, "init", "-q", "--bare", remote);
    git(clone, "remote", "add", "origin", remote);
    git(clone, "push", "-q", "origin", "main");
    return remote;
  }

  it("pushes the branch and calls gh with the right arguments", async () => {
    const remote = await addRemote();
    const code = await runConsolidate(["--dir", clone, "--open-pr"], io({ env: { GH_TOKEN: "fake" } }));
    expect(code).toBe(0);
    expect(git(remote, "branch", "--list")).toContain(BRANCH);
    expect(git(remote, "rev-parse", "main")).toBe(git(clone, "rev-parse", "main"));
    expect(ghCalls).toHaveLength(1);
    const args = ghCalls[0]?.args ?? [];
    expect(args.slice(0, 2)).toEqual(["pr", "create"]);
    expect(args.slice(args.indexOf("--base"), args.indexOf("--base") + 2)).toEqual(["--base", "main"]);
    expect(args.slice(args.indexOf("--head"), args.indexOf("--head") + 2)).toEqual(["--head", BRANCH]);
    expect(args[args.indexOf("--title") + 1]).toBe("Memory tidy-up 2026-12-09: 4 lines in 1 file");
    const expected = (await readFile(EXPECTED_PR, "utf8")).replace("f0f90f0", git(clone, "rev-parse", "main").slice(0, 7));
    expect(ghCalls[0]?.body).toBe(expected);
    expect(out).toBe("https://github.com/example/memory/pull/7\n");
    // The temporary body file is cleaned up.
    await expect(stat(args[args.indexOf("--body-file") + 1] ?? "")).rejects.toThrow();
  });

  it("uses the --report file as the pull request body", async () => {
    await addRemote();
    const file = join(tmp, "body.md");
    expect(await runConsolidate(["--dir", clone, "--open-pr", "--report", file, "--base", "main"], io())).toBe(0);
    expect(ghCalls[0]?.args).toContain(file);
    expect(await readFile(file, "utf8")).toBe(ghCalls[0]?.body);
  });

  it("reports a gh failure and exits 1", async () => {
    await addRemote();
    const failingGh: ExecFn = (cmd, args, opts) =>
      cmd === "gh" ? Promise.resolve({ code: 1, stdout: "", stderr: "not logged in" }) : fakeExec(cmd, args, opts);
    expect(await runConsolidate(["--dir", clone, "--open-pr"], io({ exec: failingGh }))).toBe(1);
    expect(err).toContain("gh pr create failed: not logged in");
  });

  it("reports a failed push and does not call gh", async () => {
    // No remote configured, so the push fails.
    expect(await runConsolidate(["--dir", clone, "--open-pr"], io())).toBe(1);
    expect(err).toContain("git push");
    expect(ghCalls).toEqual([]);
  });

  it("refuses a local base with commits that are not on origin, and pushes nothing", async () => {
    const remote = await addRemote();
    await writeFile(join(clone, "areas/pricing.md"), `${await readFile(join(clone, "areas/pricing.md"), "utf8")}- [stated] Not pushed yet.\n`, "utf8");
    git(clone, "commit", "-q", "-am", "local only");
    expect(await runConsolidate(["--dir", clone, "--open-pr"], io())).toBe(1);
    expect(err).toContain("main has commits that are not on origin/main");
    expect(git(remote, "branch", "--list")).not.toContain(BRANCH);
    expect(git(clone, "branch", "--list")).toBe("* main");
    expect(ghCalls).toEqual([]);
  });

  it("does not open a pull request when there is nothing to change", async () => {
    await rm(join(clone, "areas/snoozly.md"));
    git(clone, "commit", "-q", "-am", "remove");
    expect(await runConsolidate(["--dir", clone, "--open-pr"], io())).toBe(0);
    expect(ghCalls).toEqual([]);
  });
});

describe("consolidate CLI: branch guard", () => {
  /** A bare remote that already has main, and a clone that has only a work branch (no local main). */
  async function cloneWithoutMain(): Promise<string> {
    const remote = join(tmp, "remote.git");
    git(tmp, "init", "-q", "--bare", "-b", "main", remote);
    git(clone, "remote", "add", "origin", remote);
    git(clone, "push", "-q", "origin", "main");
    git(clone, "checkout", "-q", "-b", "dev");
    git(clone, "branch", "-D", "main");
    return remote;
  }

  it("refuses --branch main --base dev when there is no local main, and leaves the remote main alone", async () => {
    const remote = await cloneWithoutMain();
    const mainBefore = git(remote, "rev-parse", "main");
    expect(await runConsolidate(["--dir", clone, "--open-pr", "--branch", "main", "--base", "dev"], io())).toBe(2);
    expect(err).toContain("already exists on origin");
    expect(git(remote, "rev-parse", "main")).toBe(mainBefore);
    expect(git(clone, "branch", "--list")).toBe("* dev");
    expect(ghCalls).toEqual([]);
  });

  it("refuses the remote's default branch even when it is not listed as a branch yet", async () => {
    const remote = join(tmp, "remote.git");
    git(tmp, "init", "-q", "--bare", "-b", "main", remote);
    git(clone, "remote", "add", "origin", remote);
    git(clone, "push", "-q", "origin", "main");
    // A remote whose HEAD points at a branch that has no commits yet: --symref names it, --heads does not.
    const unborn: ExecFn = async (cmd, args, opts) =>
      cmd === "git" && args[0] === "ls-remote" && args.includes("--symref")
        ? { code: 0, stdout: "ref: refs/heads/trunk\tHEAD\n", stderr: "" }
        : fakeExec(cmd, args, opts);
    expect(await runConsolidate(["--dir", clone, "--apply", "--branch", "trunk"], io({ exec: unborn }))).toBe(2);
    expect(err).toContain("remote's default branch (trunk)");
    expect(git(clone, "branch", "--list")).toBe("* main");
  });

  it("takes the default branch from the clone's record when the remote cannot be asked", async () => {
    const remote = join(tmp, "remote.git");
    git(tmp, "init", "-q", "--bare", "-b", "main", remote);
    git(clone, "remote", "add", "origin", remote);
    git(clone, "push", "-q", "origin", "main");
    git(clone, "remote", "set-head", "origin", "main");
    const offline: ExecFn = async (cmd, args, opts) =>
      cmd === "git" && args[0] === "ls-remote" ? { code: 128, stdout: "", stderr: "offline" } : fakeExec(cmd, args, opts);
    // Without --open-pr an unreachable remote is tolerated, but the recorded default is still protected.
    git(clone, "checkout", "-q", "-b", "dev");
    git(clone, "branch", "-D", "main");
    expect(await runConsolidate(["--dir", clone, "--apply", "--branch", "main", "--base", "dev"], io({ exec: offline }))).toBe(2);
    expect(err).toContain("remote's default branch (main)");
  });

  it("refuses when there is no local base and HEAD has commits beyond origin/<base>", async () => {
    const remote = await cloneWithoutMain();
    await writeFile(join(clone, "areas/pricing.md"), `${await readFile(join(clone, "areas/pricing.md"), "utf8")}- [stated] Work on dev.\n`, "utf8");
    git(clone, "commit", "-q", "-am", "dev work");
    expect(await runConsolidate(["--dir", clone, "--open-pr", "--base", "main"], io())).toBe(1);
    expect(err).toContain(`is not the tip of main (${git(remote, "rev-parse", "main").slice(0, 7)})`);
    expect(git(remote, "branch", "--list")).not.toContain(BRANCH);
    expect(ghCalls).toEqual([]);
  });

  it("refuses a branch that exists only on the remote", async () => {
    const remote = await cloneWithoutMain();
    git(clone, "push", "-q", "origin", "dev:refs/heads/tidy/taken");
    expect(await runConsolidate(["--dir", clone, "--open-pr", "--branch", "tidy/taken", "--base", "main"], io())).toBe(2);
    expect(err).toContain("branch tidy/taken already exists on origin");
    expect(git(remote, "rev-parse", "tidy/taken")).toBe(git(clone, "rev-parse", "dev"));
  });

  it.each([["bad..name"], ["has space"], ["-dash"], ["@{-1}"], ["trailing/"], ["a.lock"]])("refuses the invalid branch name %j", async (name) => {
    expect(await runConsolidate([`--dir=${clone}`, "--apply", `--branch=${name}`], io())).toBe(2);
    expect(err).toContain("is not a valid new branch name");
    expect(git(clone, "branch", "--list")).toBe("* main");
  });

  it("pushes with an explicit refspec", async () => {
    const remote = join(tmp, "remote.git");
    git(tmp, "init", "-q", "--bare", "-b", "main", remote);
    git(clone, "remote", "add", "origin", remote);
    git(clone, "push", "-q", "origin", "main");
    const pushes: string[][] = [];
    const spy: ExecFn = (cmd, args, opts) => {
      if (cmd === "git" && args[0] === "push") pushes.push(args);
      return fakeExec(cmd, args, opts);
    };
    expect(await runConsolidate(["--dir", clone, "--open-pr"], io({ exec: spy }))).toBe(0);
    expect(pushes).toEqual([["push", "-u", "origin", `refs/heads/${BRANCH}:refs/heads/${BRANCH}`]]);
    expect(git(remote, "rev-parse", BRANCH)).toBe(git(clone, "rev-parse", BRANCH));
  });

  it("stages files as literal paths", async () => {
    const adds: (Record<string, string | undefined> | undefined)[] = [];
    const spy: ExecFn = (cmd, args, opts) => {
      if (cmd === "git" && args[0] === "add") adds.push(opts.env);
      return fakeExec(cmd, args, opts);
    };
    expect(await runConsolidate(["--dir", clone, "--apply"], io({ exec: spy }))).toBe(0);
    expect(adds).toEqual([{ GIT_LITERAL_PATHSPECS: "1" }]);
  });

  it("does not let an unreachable origin stop a local --apply, but stops --open-pr", async () => {
    git(clone, "remote", "add", "origin", join(tmp, "nowhere.git"));
    expect(await runConsolidate(["--dir", clone, "--apply"], io())).toBe(0);
    git(clone, "checkout", "-q", "main");
    git(clone, "branch", "-D", BRANCH);
    err = "";
    expect(await runConsolidate(["--dir", clone, "--open-pr"], io())).toBe(1);
    expect(err).toContain(`could not check origin for branch ${BRANCH}`);
    expect(git(clone, "branch", "--list")).toBe("* main");
  });
});

describe("consolidate CLI: --all", () => {
  it("lists every finding instead of the summary", async () => {
    expect(await runConsolidate(["--dir", clone, "--all"], io())).toBe(0);
    expect(out).toContain("## Past review");
    expect(out).toContain("  - `areas/old-notes.md:8`");
  });
});

describe("consolidate CLI: options", () => {
  it("passes the loaded embedder through with --dense, and not otherwise", async () => {
    let loaded = 0;
    const embedder = { model: "fake", dimensions: 2, embed: async (t: string[]) => t.map(() => new Float32Array([1, 0])) };
    const loadEmbedder = async () => {
      loaded++;
      return embedder;
    };
    expect(await runConsolidate(["--dir", clone], io({ loadEmbedder }))).toBe(0);
    expect(loaded).toBe(0);
    expect(await runConsolidate(["--dir", clone, "--dense"], io({ loadEmbedder }))).toBe(0);
    expect(loaded).toBe(1);
  });

  it("reports an embedder that cannot be loaded", async () => {
    const loadEmbedder = async () => {
      throw new Error("model not installed");
    };
    expect(await runConsolidate(["--dir", clone, "--dense"], io({ loadEmbedder }))).toBe(1);
    expect(err).toContain("model not installed");
  });

  it("gives usage errors exit code 2", async () => {
    expect(await runConsolidate([], io())).toBe(2);
    expect(err).toContain("needs --dir");
    err = "";
    expect(await runConsolidate(["--dir", clone, "--nope"], io())).toBe(2);
    expect(err).toContain("error:");
    err = "";
    expect(await runConsolidate(["--dir", join(tmp, "missing")], io())).toBe(1);
  });

  it("prints help", async () => {
    expect(await runConsolidate(["--help"], io())).toBe(0);
    expect(out).toContain("--open-pr");
  });
});

describe("defaultExec", () => {
  it("returns the exit code and output instead of throwing", async () => {
    const ok = await defaultExec("git", ["--version"], { cwd: tmp });
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("git version");
    const failed = await defaultExec("git", ["rev-parse", "--verify", "nope"], { cwd: tmp });
    expect(failed.code).not.toBe(0);
    const missing = await defaultExec("definitely-not-a-program", [], { cwd: tmp });
    expect(missing.code).toBe(127);
  });
});
