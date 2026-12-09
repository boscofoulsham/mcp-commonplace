// `mcp-commonplace consolidate`: run the consolidation pass over a clone of the memory repo, print
// or save the report and, with --apply, put the proposed edits on a NEW branch (never the base
// branch). With --open-pr the branch is pushed and a pull request opened through the gh CLI.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { consolidate } from "../core/consolidate/index.ts";
import { planChanges } from "../core/consolidate/patch.ts";
import { renderReport } from "../core/consolidate/report.ts";
import type { ConsolidationReport, ProposedChange } from "../core/consolidate/types.ts";
import { isoDay } from "../core/temporal.ts";
import type { Embedder } from "../core/types.ts";
import { snapshotFromDir } from "./brief.ts";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program and reports its exit code instead of throwing, so callers decide what a failure means. */
export type ExecFn = (cmd: string, args: string[], opts: { cwd: string; env?: Record<string, string | undefined> }) => Promise<ExecResult>;

export interface ConsolidateIo {
  out: (text: string) => void;
  err: (text: string) => void;
  now: () => Date;
  env: Record<string, string | undefined>;
  /** Runs git and gh. Default: node:child_process. Tests inject a fake gh. */
  exec?: ExecFn;
  /** Loads the dense embedder for --dense. Default: dynamic import of src/store/index/local.ts. */
  loadEmbedder?: () => Promise<Embedder>;
}

class UsageError extends Error {}

export const defaultExec: ExecFn = (cmd, args, opts) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd: opts.cwd, env: { ...process.env, ...opts.env } as NodeJS.ProcessEnv, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 127) : 0;
        resolve({ code, stdout: String(stdout), stderr: error && typeof error.code !== "number" ? error.message : String(stderr) });
      },
    );
  });

/** The default embedder is imported only when --dense is given: it pulls in the model runtime. */
async function loadLocalEmbedder(): Promise<Embedder> {
  const specifier = "../store/index/local.ts";
  const mod = (await import(specifier)) as { LocalEmbedder?: new () => Embedder };
  if (typeof mod.LocalEmbedder !== "function") throw new Error("the local embedder is not available in this build");
  return new mod.LocalEmbedder();
}

export const CONSOLIDATE_HELP = `Usage:
  mcp-commonplace consolidate --dir <clone-dir> [--report <file>] [--dense] [--all] [--fail-on-findings]
                              [--apply [--base main] [--branch consolidate/YYYY-MM-DD] [--open-pr]]

Default is a dry run: prints the report and changes nothing. --apply writes the proposed edits to a new
branch in the clone and commits them there; the base branch is never touched. --open-pr (which implies
--apply) also pushes the branch to origin and opens a pull request with gh. The branch must be new: it is
refused if it is the base branch, the remote's default branch, or already exists here or on origin.
--all lists every finding in the report instead of a summary of the long sections.
`;

async function git(exec: ExecFn, cwd: string, args: string[], env?: Record<string, string>): Promise<ExecResult> {
  return exec("git", args, env ? { cwd, env } : { cwd });
}

async function gitOk(exec: ExecFn, cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const r = await git(exec, cwd, args, env);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`);
  return r.stdout;
}

function summary(report: ConsolidationReport, changes: ProposedChange[]): string {
  const edited = changes.reduce((n, c) => n + c.edits.length, 0);
  return `${report.duplicates.length} duplicates, ${report.conflicts.length} conflicts, ${report.supersedeCandidates.length} possible updates, ${report.stale.length} past review; ${edited} line edits proposed in ${changes.length} files`;
}

/** Paths are file names, never patterns: no globbing or magic in `git add`. */
const LITERAL_PATHS = { GIT_LITERAL_PATHSPECS: "1" };

/** The remote's default branch: asked of the remote when reachable, else what the clone last recorded. */
async function remoteDefaultBranch(exec: ExecFn, dir: string): Promise<string | undefined> {
  const live = await git(exec, dir, ["ls-remote", "--symref", "origin", "HEAD"]);
  const fromRemote = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(live.stdout)?.[1];
  if (fromRemote) return fromRemote;
  const local = await git(exec, dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  return local.code === 0 ? local.stdout.trim().replace(/^origin\//, "") : undefined;
}

/**
 * Refuses a branch name that could touch anything but a brand new branch. The base branch may not
 * exist locally (a clone can hold only a work branch), so names are checked against the remote too.
 */
async function checkBranch(exec: ExecFn, dir: string, opts: { base: string; branch: string }, remote: boolean): Promise<void> {
  const { base, branch } = opts;
  // A leading dash would be read as an option, and check-ref-format --branch expands "@{-1}" to the previous branch.
  const checked = branch.startsWith("-") ? undefined : await git(exec, dir, ["check-ref-format", "--branch", branch]);
  if (!checked || checked.code !== 0 || checked.stdout.trim() !== branch) throw new UsageError(`--branch ${JSON.stringify(branch)} is not a valid new branch name`);
  if (branch === base) throw new UsageError(`--branch must not be the base branch (${base}); consolidation never commits there`);
  const exists = await git(exec, dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (exists.code === 0) throw new UsageError(`branch ${branch} already exists; choose another with --branch`);
  const hasOrigin = (await git(exec, dir, ["remote", "get-url", "origin"])).code === 0;
  if (!hasOrigin) return;
  const onRemote = await git(exec, dir, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
  // Without --open-pr nothing is pushed, so an unreachable remote does not stop a local branch.
  if (onRemote.code !== 0 && remote) throw new Error(`could not check origin for branch ${branch}: ${onRemote.stderr.trim() || `exit ${onRemote.code}`}`);
  if (onRemote.stdout.trim() !== "") throw new UsageError(`branch ${branch} already exists on origin; choose another with --branch`);
  const remoteDefault = await remoteDefaultBranch(exec, dir);
  if (remoteDefault === branch) throw new UsageError(`--branch must not be the remote's default branch (${branch}); consolidation never commits there`);
}

/** Puts the changes on a new branch off the current HEAD and commits them there. Returns the commit message title. */
async function applyOnBranch(
  exec: ExecFn,
  dir: string,
  opts: { base: string; branch: string; remote: boolean },
  changes: ProposedChange[],
  report: ConsolidationReport,
): Promise<{ title: string }> {
  const inside = await git(exec, dir, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0) throw new UsageError(`${dir} is not a git clone, so --apply cannot make a branch`);
  await checkBranch(exec, dir, opts, opts.remote);
  const dirty = await gitOk(exec, dir, ["status", "--porcelain"]);
  if (dirty.trim() !== "") throw new UsageError("the working tree has uncommitted changes; commit or stash them first so the pull request holds only the tidy-up");
  const original = (await gitOk(exec, dir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  const edited = changes.reduce((n, c) => n + c.edits.length, 0);
  const title = `Memory tidy-up ${report.stats.today}: ${edited} ${edited === 1 ? "line" : "lines"} in ${changes.length} ${changes.length === 1 ? "file" : "files"}`;
  await gitOk(exec, dir, ["checkout", "-b", opts.branch]);
  try {
    for (const c of changes) await writeFile(join(dir, c.path), c.after, "utf8");
    await gitOk(exec, dir, ["add", "--", ...changes.map((c) => c.path)], LITERAL_PATHS);
    const body = [
      "Proposed by mcp-commonplace consolidate (no model used). Review before merging.",
      "",
      ...changes.flatMap((c) => c.edits.map((e) => `- ${c.path}:${e.line} ${e.note}`)),
    ].join("\n");
    await gitOk(exec, dir, ["commit", "-m", title, "-m", body]);
  } catch (e) {
    // Put the clone back as it was: the tree was clean, so a forced checkout loses nothing.
    await git(exec, dir, ["checkout", "-f", original]);
    await git(exec, dir, ["branch", "-D", opts.branch]);
    throw e;
  }
  return { title };
}

export async function runConsolidate(args: string[], io: ConsolidateIo): Promise<number> {
  try {
    return await run(args, io);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`error: ${e.message}\nRun with --help for usage.\n`);
      return 2;
    }
    io.err(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

async function run(args: string[], io: ConsolidateIo): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      allowPositionals: false,
      strict: true,
      options: {
        dir: { type: "string" },
        report: { type: "string" },
        apply: { type: "boolean" },
        "open-pr": { type: "boolean" },
        base: { type: "string" },
        branch: { type: "string" },
        dense: { type: "boolean" },
        all: { type: "boolean" },
        "fail-on-findings": { type: "boolean" },
        help: { type: "boolean" },
      },
    }));
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  if (values.help) {
    io.out(CONSOLIDATE_HELP);
    return 0;
  }
  if (!values.dir) throw new UsageError("consolidate needs --dir <clone-dir>");
  const dir = values.dir;
  const openPr = values["open-pr"] === true;
  const apply = values.apply === true || openPr;
  const base = values.base ?? "main";
  const now = io.now();
  const branch = values.branch ?? `consolidate/${isoDay(now)}`;
  const exec = io.exec ?? defaultExec;

  const snapshot = await snapshotFromDir(dir);
  const head = await git(exec, dir, ["rev-parse", "HEAD"]);
  if (head.code === 0 && head.stdout.trim()) snapshot.head = head.stdout.trim();
  const embedder = values.dense ? await (io.loadEmbedder ?? loadLocalEmbedder)() : undefined;

  const report = await consolidate(snapshot, { now, embedder });
  const plan = planChanges(snapshot, report, { now });
  const changes = plan.changes;
  // The pull-request wording is only true when a branch is made, which needs something to change.
  const text = renderReport(report, plan, { mode: apply && changes.length > 0 ? "pull-request" : "dry-run", all: values.all === true });
  const findings = report.duplicates.length + report.conflicts.length + report.supersedeCandidates.length + report.stale.length;
  const exitCode = values["fail-on-findings"] && findings > 0 ? 1 : 0;

  let reportPath = values.report;
  let tempDir: string | undefined;
  try {
    if (apply && changes.length > 0) {
      // Checks and the branch come first, so a refusal leaves no report file or branch behind.
      const { title } = await applyOnBranch(exec, dir, { base, branch, remote: openPr }, changes, report);
      if (reportPath) {
        await writeFile(reportPath, text, "utf8");
        io.err(`Report written to ${reportPath}\n`);
      }
      io.err(`Committed ${summary(report, changes)} to branch ${branch}.\n`);
      if (openPr) {
        if (!reportPath) {
          tempDir = await mkdtemp(join(tmpdir(), "consolidate-"));
          reportPath = join(tempDir, "report.md");
          await writeFile(reportPath, text, "utf8");
        }
        // An explicit refspec pushes this one branch to the same name, whatever push.default says.
        await gitOk(exec, dir, ["push", "-u", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
        const pr = await exec("gh", ["pr", "create", "--base", base, "--head", branch, "--title", title, "--body-file", reportPath], { cwd: dir, env: io.env });
        if (pr.code !== 0) throw new Error(`gh pr create failed: ${pr.stderr.trim() || `exit ${pr.code}`}`);
        io.out(`${pr.stdout.trim()}\n`);
      } else if (!values.report) {
        io.out(text);
      }
    } else {
      if (apply) io.err("Nothing to change automatically, so no branch or pull request was made.\n");
      if (reportPath) {
        await writeFile(reportPath, text, "utf8");
        io.err(`Report written to ${reportPath}\n`);
      } else {
        io.out(text);
      }
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
  return exitCode;
}
