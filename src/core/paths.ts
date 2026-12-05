// Path rules for memory files (DESIGN 2.1). Every tool call normalises its path here first.
import { MemoryError } from "./types.ts";

export type Section = "profile" | "preferences" | "areas" | "people" | "topics" | "projects" | "evals";

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SEGMENTS = 4;
const SECTION_DIRS = new Set(["areas", "people", "topics"]);
const ROOT_FILES = new Set(["profile.md", "preferences.md"]);
const PROJECT_FILES = new Set(["profile.md", "preferences.md", "index.md", "overview.md"]);
const EVAL_FILE = /^\d{4}-(0[1-9]|1[0-2])\.jsonl$/;
const EVAL_DIRS = new Set(["handbacks", "outcomes"]);

export const VALID_ROOTS_HINT =
  "Valid paths: profile.md, preferences.md, areas/<slug>.md, people/<slug>.md, topics/<slug>.md, " +
  "projects/<slug>/profile.md, projects/<slug>/preferences.md, projects/<slug>/index.md, projects/<slug>/overview.md, " +
  "projects/<slug>/<slug>.md, projects/<slug>/areas/<slug>.md, projects/<slug>/people/<slug>.md, projects/<slug>/topics/<slug>.md. " +
  "A slug is lowercase ASCII letters, digits and hyphens (1 to 64 characters, starting with a letter or digit), e.g. topics/agent-lessons.md.";

function invalid(input: string, reason: string, extraHint?: string): MemoryError {
  // Never echo control characters or very long input back.
  const shown = input.replace(/[^\x20-\x7e]/g, "?").slice(0, 120);
  return new MemoryError("INVALID_PATH", `Invalid memory path "${shown}": ${reason}.`, {
    hint: extraHint ? `${extraHint} ${VALID_ROOTS_HINT}` : VALID_ROOTS_HINT,
  });
}

function checkSlugFile(input: string, segment: string, ext: string): void {
  if (!segment.endsWith(ext)) throw invalid(input, `file names must end in ${ext}`);
  const stem = segment.slice(0, -ext.length);
  if (!SLUG.test(stem)) {
    throw invalid(input, `"${stem}" is not a valid slug`, "Use lowercase letters, digits and hyphens only.");
  }
}

/**
 * Validates a memory path and returns it in canonical form.
 * Throws MemoryError INVALID_PATH (with a hint listing the valid roots) for anything outside the layout.
 * evals/handbacks/YYYY-MM.jsonl and evals/outcomes/YYYY-MM.jsonl are accepted only with allowEvals.
 */
export function normalisePath(input: string, opts: { allowEvals?: boolean } = {}): string {
  if (typeof input !== "string" || input.length === 0) throw invalid(String(input ?? ""), "the path is empty");
  if (input.length > 300) throw invalid(input, "the path is too long");
  // ASCII printable only: rejects control characters, bidi marks, zero-width and lookalike characters.
  if (/[^\x20-\x7e]/.test(input)) {
    throw invalid(input, "only plain ASCII characters are allowed (no control, invisible or lookalike characters)");
  }
  if (input.includes("\\")) throw invalid(input, "backslashes are not allowed; use forward slashes");
  if (input.includes("%")) throw invalid(input, "percent-encoding is not allowed");
  if (/\s/.test(input)) throw invalid(input, "spaces are not allowed", "Use hyphens instead of spaces.");
  if (input.startsWith("/")) throw invalid(input, "paths are relative to the memory root and must not start with /");
  if (input.endsWith("/")) throw invalid(input, "the path names a folder, not a file", "Add a file name ending in .md.");
  if (input !== input.toLowerCase()) {
    throw invalid(input, "paths must be lowercase", `Did you mean "${input.toLowerCase()}"?`);
  }

  const segments = input.split("/");
  for (const seg of segments) {
    if (seg === "") throw invalid(input, "empty path segments (//) are not allowed");
    if (seg === "." || seg === "..") throw invalid(input, `"${seg}" segments are not allowed`);
    if (seg.startsWith(".")) throw invalid(input, "dotfiles and hidden folders are not allowed");
    if (seg.startsWith("~")) throw invalid(input, "home-relative paths are not allowed");
  }
  if (segments.length > MAX_SEGMENTS) throw invalid(input, `at most ${MAX_SEGMENTS} path segments are allowed`);

  const [root, second, third, fourth] = segments as [string, ...Array<string | undefined>];

  if (root === "evals") {
    if (!opts.allowEvals) {
      throw invalid(
        input,
        "evals/ is not writable by memory tools",
        "Handback and outcome logs are written only by the log_handback and log_outcome tools.",
      );
    }
    if (segments.length !== 3 || !second || !EVAL_DIRS.has(second) || !third || !EVAL_FILE.test(third)) {
      throw invalid(input, "eval logs must be evals/handbacks/YYYY-MM.jsonl or evals/outcomes/YYYY-MM.jsonl");
    }
    return input;
  }

  if (segments.length === 1) {
    if (ROOT_FILES.has(root)) return input;
    throw invalid(input, "only profile.md and preferences.md may sit at the root", "Put other files in a folder, e.g. topics/<slug>.md.");
  }

  if (SECTION_DIRS.has(root)) {
    if (segments.length !== 2 || !second) {
      throw invalid(input, `${root}/ holds files directly, with no subfolders`);
    }
    checkSlugFile(input, second, ".md");
    return input;
  }

  if (root === "projects") {
    if (!second || !SLUG.test(second)) {
      throw invalid(input, "projects/ must be followed by a project slug, e.g. projects/snoozly/profile.md");
    }
    if (segments.length === 2) throw invalid(input, "a project path needs a file inside the project folder");
    if (segments.length === 3 && third) {
      if (PROJECT_FILES.has(third) || third === `${second}.md`) return input;
      if (SECTION_DIRS.has(third)) throw invalid(input, "the path names a folder, not a file");
      throw invalid(
        input,
        `"${third}" is not a valid project file`,
        `Project files are profile.md, preferences.md, index.md, overview.md or ${second}.md; put everything else under areas/, people/ or topics/ inside the project.`,
      );
    }
    if (third && SECTION_DIRS.has(third) && fourth) {
      checkSlugFile(input, fourth, ".md");
      return input;
    }
    throw invalid(input, "inside a project, use areas/, people/ or topics/");
  }

  throw invalid(input, `"${root}" is not a memory root`);
}

/** True when the path is a valid memory (.md) path. Eval logs are not memory paths. */
export function isMemoryPath(path: string): boolean {
  try {
    normalisePath(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The section a path belongs to, for review windows and privacy rules.
 * Project paths report their inner section: projects/snoozly/areas/x.md gives "areas",
 * projects/snoozly/profile.md gives "profile", projects/snoozly/index.md gives "projects".
 * Best effort on unvalidated input: unknown roots give "topics".
 */
export function sectionOf(path: string): Section {
  const segments = path.split("/");
  const root = segments[0] ?? "";
  if (root === "evals") return "evals";
  if (root === "projects") {
    const inner = segments[2] ?? "";
    if (segments.length >= 4 && SECTION_DIRS.has(inner)) return inner as Section;
    if (inner === "profile.md") return "profile";
    if (inner === "preferences.md") return "preferences";
    return "projects";
  }
  if (root === "profile.md") return "profile";
  if (root === "preferences.md") return "preferences";
  if (SECTION_DIRS.has(root)) return root as Section;
  return "topics";
}

/** The slug of a memory file (file name without .md), used as the default frontmatter name. */
export function slugOf(path: string): string {
  const last = path.split("/").pop() ?? path;
  return last.replace(/\.(md|jsonl)$/, "");
}
