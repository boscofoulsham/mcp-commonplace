import { execFileSync } from "node:child_process";
import { REPO_ROOT } from "./env.ts";

/** The checked-out commit, or null when git is missing or this is not a checkout. */
export function currentCommit(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}
