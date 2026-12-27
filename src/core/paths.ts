// Path rules for memory files (DESIGN 2.1). Every tool call normalises its path here first.
import { MemoryError } from "./types.ts";

export type Section = "profile" | "preferences" | "areas" | "people" | "topics" | "projects" | "evals";

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SEGMENTS = 4;
const SECTION_DIRS = new Set(["areas", "people", "topics"]);
/** The top-level folders that hold memory files, documents and file metadata. evals/ is the only other one the server uses. */
export const MEMORY_ROOTS = ["areas", "people", "topics", "projects", "docs", "files"] as const;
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

/**
 * The folder name of the project a file belongs to, when the file's own name does not already say it: "alpha" for
 * projects/alpha/overview.md, undefined for a file of that project called "Alpha plan". Ranking treats it as another
 * name of the file, because "overview" alone does not say what the file is about.
 */
export function projectNameOf(path: string, fileName: string): string | undefined {
  const folder = /^projects\/([^/]+)\//.exec(path)?.[1];
  if (!folder) return undefined;
  const words = (s: string): string => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  return words(fileName).includes(words(folder)) ? undefined : folder;
}

// ---------------------------------------------------------------------------
// Documents and stored files (docs/memory-format.md). These sit beside memory files, not inside
// the memory layout above: normalisePath refuses them, so memory_write, memory_append and the other
// fact tools can never touch them, and only the document and file tools write them.
// ---------------------------------------------------------------------------

/** Most parts a document may have; part names have three digits. */
export const MAX_DOCUMENT_PARTS = 999;
const PART_FILE = /^part-(\d{3})\.md$/;

export interface DocumentPath {
  /** "docs/<slug>" or "projects/<project>/docs/<slug>". */
  dir: string;
  slug: string;
  project?: string;
  /** 0 for index.md, otherwise the part number. */
  part: number;
}

export interface FileMetaPath {
  path: string;
  slug: string;
  project?: string;
}

/** True when `s` is a valid slug (lowercase ASCII letters, digits and hyphens, 1 to 64 characters). */
export function isSlug(s: string): boolean {
  return SLUG.test(s);
}

/** Folder of a document, e.g. "docs/thornley-prep" or "projects/snoozly/docs/launch-plan". */
export function documentDir(slug: string, project?: string): string {
  return project ? `projects/${project}/docs/${slug}` : `docs/${slug}`;
}

/** Path of a document's part file; part 0 is index.md. */
export function documentFile(dir: string, part: number): string {
  return part === 0 ? `${dir}/index.md` : `${dir}/part-${String(part).padStart(3, "0")}.md`;
}

/** Parses a document file path (index.md or part-NNN.md), or returns null for anything else. */
export function parseDocumentPath(path: string): DocumentPath | null {
  if (typeof path !== "string" || path.length > 300 || /[^\x20-\x7e]/.test(path)) return null;
  const seg = path.split("/");
  let project: string | undefined;
  let rest: string[];
  if (seg[0] === "docs" && seg.length === 3) rest = seg.slice(1);
  else if (seg[0] === "projects" && seg.length === 5 && seg[2] === "docs" && SLUG.test(seg[1] ?? "")) {
    project = seg[1];
    rest = seg.slice(3);
  } else return null;
  const [slug, file] = rest as [string, string];
  if (!SLUG.test(slug)) return null;
  let part: number;
  if (file === "index.md") part = 0;
  else {
    const m = PART_FILE.exec(file);
    if (!m) return null;
    part = Number(m[1]);
    if (part < 1) return null;
  }
  return { dir: documentDir(slug, project), slug, ...(project ? { project } : {}), part };
}

/** Path of a stored file's metadata, e.g. "files/scan.md" or "projects/snoozly/files/deck.md". */
export function fileMetaPath(slug: string, project?: string): string {
  return project ? `projects/${project}/files/${slug}.md` : `files/${slug}.md`;
}

/** Parses a stored file's metadata path, or returns null for anything else. */
export function parseFileMetaPath(path: string): FileMetaPath | null {
  if (typeof path !== "string" || path.length > 300 || /[^\x20-\x7e]/.test(path)) return null;
  const seg = path.split("/");
  let project: string | undefined;
  let file: string;
  if (seg[0] === "files" && seg.length === 2) file = seg[1] ?? "";
  else if (seg[0] === "projects" && seg.length === 4 && seg[2] === "files" && SLUG.test(seg[1] ?? "")) {
    project = seg[1];
    file = seg[3] ?? "";
  } else return null;
  if (!file.endsWith(".md")) return null;
  const slug = file.slice(0, -3);
  if (!SLUG.test(slug)) return null;
  return { path, slug, ...(project ? { project } : {}) };
}

/** What kind of stored file a path is: a memory file, a document file (index or part), a file's metadata, or null. */
export function entryKind(path: string): "memory" | "document" | "file" | null {
  if (isMemoryPath(path)) return "memory";
  if (parseDocumentPath(path)) return "document";
  if (parseFileMetaPath(path)) return "file";
  return null;
}

/** Turns free text (a title or file name) into a slug: lowercase ASCII words joined by hyphens, at most 64 characters. */
export function slugify(text: string, fallback = "document"): string {
  const ascii = text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const slug = ascii.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56).replace(/-+$/, "");
  return SLUG.test(slug) ? slug : fallback;
}

/** Checks an optional project slug input; throws INVALID_PATH for a bad one. */
export function checkProject(project: string | undefined): string | undefined {
  if (project === undefined || project === "") return undefined;
  if (!SLUG.test(project)) {
    throw new MemoryError("INVALID_PATH", `Invalid project "${project.replace(/[^\x20-\x7e]/g, "?").slice(0, 80)}".`, {
      hint: "A project is a slug: lowercase letters, digits and hyphens, e.g. snoozly.",
    });
  }
  return project;
}

/** Tools whose commits may change memory files: they run the memory checks themselves (src/core/session). */
const MEMORY_COMMIT_TOOLS = new Set(["memory_save_session", "memory_undo", "nightly_tidy"]);
const SAVE_RECORD = /^evals\/saves\/\d{4}-(?:0[1-9]|1[0-2])\/sv_[0-9a-z_-]{1,40}\.json$/;
const TIDY_LOG = /^evals\/tidy\/(?:\d{4}-(?:0[1-9]|1[0-2])\.jsonl|keep\.json)$/;

/**
 * Stores call this in commitMany. Session saves, undos and the nightly tidy may write memory files and their own
 * records; every other tool may write only documents, so a multi-file commit can never skip the checks the
 * single-file tools run.
 */
export function assertCommitPaths(paths: string[], tool: string): void {
  const memory = MEMORY_COMMIT_TOOLS.has(tool);
  for (const p of paths) {
    if (memory ? !(isMemoryPath(p) || SAVE_RECORD.test(p) || TIDY_LOG.test(p)) : !parseDocumentPath(p)) {
      throw new MemoryError("INVALID_PATH", `A multi-file commit may only write ${memory ? "memory files and save records" : "document files"}, not "${p.replace(/[^\x20-\x7e]/g, "?").slice(0, 120)}".`);
    }
  }
}
