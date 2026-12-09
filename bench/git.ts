import { execFileSync } from "node:child_process";
import { REPO_ROOT } from "./env.ts";

/**
 * The checked-out commit, or null when git is missing or this is not a checkout. When the working
 * tree has uncommitted changes outside bench/results/ (tracked or untracked), the commit alone could
 * not have produced the run, so " (uncommitted changes)" is appended.
 */
export function currentCommit(): string | null {
  try {
    const run = (args: string[]): string =>
      execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const sha = run(["rev-parse", "HEAD"]).trim();
    if (!sha) return null;
    return isDirty(run(["status", "--porcelain"])) ? `${sha} (uncommitted changes)` : sha;
  } catch {
    return null;
  }
}

/** True when `git status --porcelain` output lists any path outside bench/results/. */
export function isDirty(porcelain: string): boolean {
  return porcelain
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter((path) => path !== "")
    .some((path) => !path.replace(/^"/, "").startsWith("bench/results/"));
}
