// Git helpers shared by the commands that propose changes to a memory clone (`consolidate`, `ingest`):
// check the clone, cut a NEW branch from the verified tip of the base branch, write and commit files
// there, push that one branch and open a pull request. Everything goes through an injectable ExecFn so
// tests can run real git and a fake gh.
import { execFile } from "node:child_process";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program and reports its exit code instead of throwing, so callers decide what a failure means. */
export type ExecFn = (cmd: string, args: string[], opts: { cwd: string; env?: Record<string, string | undefined> }) => Promise<ExecResult>;

/** A mistake in how the command was used (exit 2), as opposed to a failure while doing the work (exit 1). */
export class UsageError extends Error {}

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

/** Words that name the command in messages, so each command's errors read as its own. */
export interface BranchWording {
  /** "consolidation": used in "<command> never commits there". */
  command: string;
  /** "tidy-up": used in "so the pull request holds only the <change>". */
  change: string;
}

export interface BranchOptions {
  base: string;
  branch: string;
  /** True when the branch will be pushed, so the remote must be reachable and agree with the base tip. */
  remote: boolean;
  wording: BranchWording;
}

export async function git(exec: ExecFn, cwd: string, args: string[], env?: Record<string, string>): Promise<ExecResult> {
  return exec("git", args, env ? { cwd, env } : { cwd });
}

export async function gitOk(exec: ExecFn, cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const r = await git(exec, cwd, args, env);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`);
  return r.stdout;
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
async function checkBranch(exec: ExecFn, dir: string, opts: BranchOptions): Promise<void> {
  const { base, branch, remote } = opts;
  // A leading dash would be read as an option, and check-ref-format --branch expands "@{-1}" to the previous branch.
  const checked = branch.startsWith("-") ? undefined : await git(exec, dir, ["check-ref-format", "--branch", branch]);
  if (!checked || checked.code !== 0 || checked.stdout.trim() !== branch) throw new UsageError(`--branch ${JSON.stringify(branch)} is not a valid new branch name`);
  if (branch === base) throw new UsageError(`--branch must not be the base branch (${base}); ${opts.wording.command} never commits there`);
  const exists = await git(exec, dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (exists.code === 0) throw new UsageError(`branch ${branch} already exists; choose another with --branch`);
  const hasOrigin = (await git(exec, dir, ["remote", "get-url", "origin"])).code === 0;
  if (!hasOrigin) return;
  const onRemote = await git(exec, dir, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
  // Without --open-pr nothing is pushed, so an unreachable remote does not stop a local branch.
  if (onRemote.code !== 0 && remote) throw new Error(`could not check origin for branch ${branch}: ${onRemote.stderr.trim() || `exit ${onRemote.code}`}`);
  if (onRemote.stdout.trim() !== "") throw new UsageError(`branch ${branch} already exists on origin; choose another with --branch`);
  const remoteDefault = await remoteDefaultBranch(exec, dir);
  if (remoteDefault === branch) throw new UsageError(`--branch must not be the remote's default branch (${branch}); ${opts.wording.command} never commits there`);
}

/** The commit `base` names: the local branch, or origin/<base> when the clone has no local branch of that name. */
async function baseTip(exec: ExecFn, dir: string, base: string): Promise<{ sha: string; ref: string } | undefined> {
  for (const ref of [`refs/heads/${base}`, `refs/remotes/origin/${base}`]) {
    const r = await git(exec, dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    if (r.code === 0 && r.stdout.trim()) return { sha: r.stdout.trim(), ref };
  }
  return undefined;
}

export interface Preflight {
  /** The verified tip of the base branch: the tree that is analysed and the commit the new branch starts from. */
  baseSha: string;
  /** Where to put the clone back if committing fails: the branch name, or the commit when HEAD is detached. */
  original: string;
}

/**
 * Checks the clone before it is read, so the tree that is analysed is the tree the pull request is
 * cut from: a git clone, a new branch name, HEAD exactly at the tip of the base branch (otherwise
 * commits on the current branch would ride along into the pull request) and a clean working tree.
 * With a push the base tip must also be on origin/<base> where that exists, for the same reason.
 */
export async function preflight(exec: ExecFn, dir: string, opts: BranchOptions): Promise<Preflight> {
  const inside = await git(exec, dir, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0) throw new UsageError(`${dir} is not a git clone, so --apply cannot make a branch`);
  await checkBranch(exec, dir, opts);
  const { base } = opts;
  const tip = await baseTip(exec, dir, base);
  if (!tip) throw new Error(`the base branch ${base} was not found here or as origin/${base}; pass --base with the branch the pull request should go into`);
  const head = (await gitOk(exec, dir, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (head !== tip.sha) {
    throw new Error(
      `HEAD (${head.slice(0, 7)}) is not the tip of ${base} (${tip.sha.slice(0, 7)}), so the pull request would carry other commits. ` +
        `Check out ${base} first (git checkout ${base}), or pass --base with the branch you are on.`,
    );
  }
  if (opts.remote && tip.ref === `refs/heads/${base}`) {
    const tracked = await git(exec, dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}^{commit}`]);
    if (tracked.code === 0) {
      const pushed = await git(exec, dir, ["merge-base", "--is-ancestor", tip.sha, tracked.stdout.trim()]);
      if (pushed.code !== 0) throw new Error(`${base} has commits that are not on origin/${base}; push them or remove them first, so the pull request holds only the ${opts.wording.change}`);
    }
  }
  const dirty = await gitOk(exec, dir, ["status", "--porcelain"]);
  if (dirty.trim() !== "") throw new UsageError(`the working tree has uncommitted changes; commit or stash them first so the pull request holds only the ${opts.wording.change}`);
  const name = (await gitOk(exec, dir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  return { baseSha: tip.sha, original: name === "HEAD" ? tip.sha : name };
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** The deepest ancestor of `path` that exists, resolved through symlinks. */
async function deepestExisting(path: string): Promise<string> {
  let probe = path;
  for (;;) {
    try {
      return await realpath(probe);
    } catch {
      const up = dirname(probe);
      if (up === probe) throw new Error(`cannot resolve ${path}`);
      probe = up;
    }
  }
}

/**
 * The absolute path for a file inside the clone, with its folders created. Refuses a path that
 * leaves the clone, by name or through a symlink, before anything is created. Returns the first
 * folder this call created (to undo it on failure), if any.
 */
async function prepareFile(root: string, path: string): Promise<{ abs: string; created?: string }> {
  const abs = join(root, path);
  if (isAbsolute(path) || !inside(root, abs)) throw new UsageError(`refusing to write ${JSON.stringify(path)}: it is outside the clone`);
  const parent = dirname(abs);
  const realRoot = await realpath(root);
  const realParent = await deepestExisting(parent);
  if (realParent !== realRoot && !inside(realRoot, realParent)) {
    throw new UsageError(`refusing to write ${JSON.stringify(path)}: it resolves outside the clone`);
  }
  const created = await mkdir(parent, { recursive: true });
  return { abs, ...(created ? { created } : {}) };
}

/** Puts files on a new branch cut from the verified base tip and commits them there. */
export async function commitOnBranch(
  exec: ExecFn,
  dir: string,
  checked: Preflight,
  branch: string,
  files: { path: string; content: string }[],
  message: { title: string; body: string },
): Promise<void> {
  // Reject a path outside the clone before any branch exists.
  for (const f of files) if (isAbsolute(f.path) || !inside(dir, join(dir, f.path))) throw new UsageError(`refusing to write ${JSON.stringify(f.path)}: it is outside the clone`);
  await gitOk(exec, dir, ["checkout", "-b", branch, checked.baseSha]);
  const created: string[] = [];
  try {
    for (const f of files) {
      const target = await prepareFile(dir, f.path);
      if (target.created) created.push(target.created);
      await writeFile(target.abs, f.content, "utf8");
    }
    await gitOk(exec, dir, ["add", "--", ...files.map((f) => f.path)], LITERAL_PATHS);
    await gitOk(exec, dir, ["commit", "-m", message.title, "-m", message.body]);
  } catch (e) {
    // Put the clone back as it was: the tree was clean, so a forced checkout loses nothing.
    await git(exec, dir, ["checkout", "-f", checked.original]);
    await git(exec, dir, ["branch", "-D", branch]);
    // Folders made for the new files hold only untracked files now: remove them.
    for (const c of created) await rm(c, { recursive: true, force: true });
    throw e;
  }
}

/** Pushes the one branch and opens a pull request whose body is read from a file. Returns the pull request URL line. */
export async function pushAndOpenPr(
  exec: ExecFn,
  dir: string,
  opts: { base: string; branch: string; title: string; bodyFile: string; env: Record<string, string | undefined> },
): Promise<string> {
  const { branch } = opts;
  // An explicit refspec pushes this one branch to the same name, whatever push.default says.
  await gitOk(exec, dir, ["push", "-u", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
  const pr = await exec("gh", ["pr", "create", "--base", opts.base, "--head", branch, "--title", opts.title, "--body-file", opts.bodyFile], { cwd: dir, env: opts.env });
  if (pr.code !== 0) throw new Error(`gh pr create failed: ${pr.stderr.trim() || `exit ${pr.code}`}`);
  return pr.stdout.trim();
}
