// Memory file format (DESIGN 2.2): YAML frontmatter, then one fact per line with a provenance tag.
import YAML from "yaml";
import { LIMITS, MemoryError, type FactLine, type Frontmatter, type ParsedMemoryFile, type Provenance } from "./types.ts";

export const PROVENANCE_TAGS: readonly Provenance[] = ["stated", "inferred", "observed"];

const KNOWN_KEYS = new Set(["name", "description", "aliases", "sources", "updated", "review_after"]);
const BULLET = /^\s*[-*+]\s+/;
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const TAG = /^\[(stated|inferred|observed)\]\s*/i;
/**
 * The comment that ends a line, as `/\s*<!--([\s\S]*?)-->\s*$/` would find it (from the first
 * `<!--` to a final `-->`), without that regex's quadratic backtracking on long lines.
 * `index` is where the comment's `<!--` starts.
 */
function trailingComment(text: string): { index: number; body: string } | null {
  const end = text.trimEnd();
  if (!end.endsWith("-->")) return null;
  const open = text.indexOf("<!--");
  if (open === -1 || open + 4 > end.length - 3) return null;
  return { index: open, body: text.slice(open + 4, end.length - 3) };
}
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s{0,3}(```|~~~)/;

export function emptyFrontmatter(): Frontmatter {
  return { name: "", description: "", aliases: [], sources: [], extra: {} };
}

function asString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

function asList(v: unknown): string[] {
  if (v === null || v === undefined || v === "") return [];
  if (Array.isArray(v)) return v.map(asString).filter((s) => s.length > 0);
  const s = asString(v);
  return s ? [s] : [];
}

function toFrontmatter(data: unknown): Frontmatter {
  const fm = emptyFrontmatter();
  if (!data || typeof data !== "object" || Array.isArray(data)) return fm;
  const obj = data as Record<string, unknown>;
  fm.name = asString(obj.name);
  fm.description = asString(obj.description);
  fm.aliases = asList(obj.aliases);
  fm.sources = asList(obj.sources);
  const updated = asString(obj.updated);
  if (updated) fm.updated = updated;
  const review = asString(obj.review_after);
  if (review) fm.review_after = review;
  for (const [k, v] of Object.entries(obj)) {
    if (!KNOWN_KEYS.has(k)) fm.extra[k] = v;
  }
  return fm;
}

/** Splits text into frontmatter source, body and the 1-based file line where the body starts. */
function splitFrontmatter(text: string): { yaml: string | null; body: string; bodyStartLine: number } {
  const src = text.startsWith("\ufeff") ? text.slice(1) : text;
  const lines = src.split("\n");
  if ((lines[0] ?? "").replace(/\r$/, "") !== "---") return { yaml: null, body: src, bodyStartLine: 1 };
  for (let i = 1; i < lines.length; i++) {
    const l = (lines[i] ?? "").replace(/\r$/, "");
    if (l === "---" || l === "...") {
      return { yaml: lines.slice(1, i).join("\n"), body: lines.slice(i + 1).join("\n"), bodyStartLine: i + 2 };
    }
  }
  // Unclosed frontmatter: treat the whole file as body.
  return { yaml: null, body: src, bodyStartLine: 1 };
}

function parseMeta(comment: string): { by?: string; at?: string } {
  const out: { by?: string; at?: string } = {};
  const by = /(?:^|\s)by:\s*([^\s]+)/.exec(comment);
  const at = /(?:^|\s)at:\s*(\d{4}-\d{2}-\d{2})/.exec(comment);
  if (by?.[1]) out.by = by[1];
  if (at?.[1]) out.at = at[1];
  return out;
}

/**
 * Parses one body line as a fact. Accepts "- [tag] text", "[tag] text" (no bullet) and
 * untagged bullets ("- text", tag null). Returns null for headings, blank lines and paragraph text.
 */
export function parseFactLine(raw: string, line: number, section?: string): FactLine | null {
  const clean = raw.replace(/\r$/, "");
  let rest = clean.trim();
  if (!rest) return null;
  const bullet = BULLET.exec(clean);
  if (bullet) {
    rest = clean.slice(bullet[0].length).trim();
  } else if (!TAG.test(rest)) {
    return null;
  }
  let tag: Provenance | null = null;
  const t = TAG.exec(rest);
  if (t?.[1]) {
    tag = t[1].toLowerCase() as Provenance;
    rest = rest.slice(t[0].length);
  }
  let meta: { by?: string; at?: string } = {};
  const m = trailingComment(rest);
  if (m) {
    const parsed = parseMeta(m.body);
    if (parsed.by || parsed.at) {
      meta = parsed;
      rest = rest.slice(0, m.index);
    }
  }
  const text = rest.trim();
  if (!text) return null;
  const fact: FactLine = { line, raw: clean, text, tag };
  if (meta.by) fact.by = meta.by;
  if (meta.at) fact.at = meta.at;
  if (section) fact.section = section;
  return fact;
}

export interface ParseOptions {
  /** Throw INVALID_FORMAT on malformed YAML frontmatter instead of falling back to defaults. */
  strict?: boolean;
}

/**
 * Tolerant parser. Missing or broken frontmatter gives defaults (name ""), unknown keys go to extra,
 * fact lines are collected with their 1-based file line number and nearest heading.
 */
export function parseMemoryFile(text: string, opts: ParseOptions = {}): ParsedMemoryFile {
  const { yaml, body, bodyStartLine } = splitFrontmatter(text.replace(/\r\n/g, "\n"));
  let frontmatter = emptyFrontmatter();
  if (yaml !== null) {
    try {
      frontmatter = toFrontmatter(YAML.parse(yaml));
    } catch (err) {
      if (opts.strict) {
        throw new MemoryError("INVALID_FORMAT", `The YAML frontmatter could not be parsed: ${(err as Error).message.split("\n")[0]}`, {
          hint: "Frontmatter goes between two --- lines, e.g. name: snoozly, description: when to read this file. Quote values that contain a colon.",
        });
      }
    }
  }
  const facts: FactLine[] = [];
  let section: string | undefined;
  let inFence = false;
  body.split("\n").forEach((raw, i) => {
    if (FENCE.test(raw)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const h = HEADING.exec(raw);
    if (h) {
      section = h[2] || undefined;
      return;
    }
    const fact = parseFactLine(raw, bodyStartLine + i, section);
    if (fact) facts.push(fact);
  });
  return { frontmatter, body, facts };
}

/**
 * Serialises frontmatter and body. Key order: name, description, aliases, sources, updated, review_after,
 * then unknown keys. Lists use flow style ([a, b]). Output ends with a single newline.
 */
export function serialiseMemoryFile(fm: Frontmatter, body: string): string {
  const obj: Record<string, unknown> = {
    name: fm.name,
    description: fm.description,
    aliases: [...fm.aliases],
    sources: [...fm.sources],
  };
  if (fm.updated) obj.updated = fm.updated;
  if (fm.review_after) obj.review_after = fm.review_after;
  for (const [k, v] of Object.entries(fm.extra)) {
    if (!KNOWN_KEYS.has(k)) obj[k] = v;
  }
  const doc = new YAML.Document(obj);
  YAML.visit(doc, {
    Seq(_, node) {
      node.flow = true;
    },
  });
  const yaml = doc.toString({ flowCollectionPadding: false, lineWidth: 0 });
  const cleanBody = body.replace(/\r\n/g, "\n").replace(/^\n+/, "").replace(/\s+$/, "");
  return `---\n${yaml}---\n${cleanBody ? `${cleanBody}\n` : ""}`;
}

/** Formats a fact line: "- [tag] text <!-- by:client at:YYYY-MM-DD -->". */
export function formatFactLine(text: string, tag: Provenance, meta: { by: string; at: string }): string {
  return `- [${tag}] ${text.trim()} <!-- by:${meta.by} at:${meta.at} -->`;
}

const TAG_HINT =
  'Start each line with a provenance tag: [stated] (the user said it), [inferred] (you concluded it) or [observed] (from evidence such as tests or outcomes), e.g. "- [stated] Alex Example prefers morning meetings."';

/**
 * Normalises a new fact line for append: accepts "- [stated] x" or "[stated] x", adds the bullet and
 * fills in missing "by:"/"at:" metadata. Throws INVALID_FORMAT for missing tags, newlines or over-long lines.
 */
export function normaliseNewFactLine(raw: string, meta: { by: string; at: string }): string {
  if (typeof raw !== "string") throw new MemoryError("INVALID_FORMAT", "A fact line must be a string.", { hint: TAG_HINT });
  if (/[\r\n]/.test(raw)) {
    throw new MemoryError("INVALID_FORMAT", "A fact line must not contain a line break.", {
      hint: "Send each fact as a separate item in lines[].",
    });
  }
  const trimmed = raw.replace(/\s+$/, "").replace(/^\s+/, "");
  const fact = parseFactLine(trimmed, 1);
  if (!fact || !fact.tag) {
    throw new MemoryError("INVALID_FORMAT", "The fact line has no provenance tag.", { hint: TAG_HINT });
  }
  const out = formatFactLine(fact.text, fact.tag, { by: fact.by ?? meta.by, at: fact.at ?? meta.at });
  if (out.length > LIMITS.maxLineChars) {
    throw new MemoryError("INVALID_FORMAT", `The fact line is longer than ${LIMITS.maxLineChars} characters.`, {
      hint: "Keep one short fact per line; split long notes into several facts.",
    });
  }
  return out;
}

/**
 * Validates a body for writes: every list item must carry a provenance tag. Headings, blank lines,
 * paragraph text and fenced code are allowed. Throws INVALID_FORMAT naming the first bad line.
 * lineOffset is added to reported line numbers (e.g. the number of frontmatter lines).
 */
export function validateBody(body: string, lineOffset = 0): void {
  let inFence = false;
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = (lines[i] ?? "").replace(/\r$/, "");
    if (FENCE.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const lineNo = i + 1 + lineOffset;
    if (raw.length > LIMITS.maxLineChars) {
      throw new MemoryError("INVALID_FORMAT", `Line ${lineNo} is longer than ${LIMITS.maxLineChars} characters.`, {
        hint: "Keep one short fact per line.",
        details: { line: lineNo },
      });
    }
    if (HEADING.test(raw) || !LIST_ITEM.test(raw)) continue;
    const fact = parseFactLine(raw.replace(/^(\s*)\d{1,9}[.)]/, "$1-"), lineNo);
    if (!fact || !fact.tag) {
      throw new MemoryError("INVALID_FORMAT", `Line ${lineNo} is a list item without a provenance tag.`, {
        hint: TAG_HINT,
        details: { line: lineNo },
      });
    }
  }
}

/** 1-based file line where the body starts (1 when there is no frontmatter), for mapping body lines to file lines. */
export function bodyStartLine(text: string): number {
  return splitFrontmatter(text).bodyStartLine;
}

/** Comparison key for duplicate facts: text only, ignoring tag, metadata, case and spacing. */
export function factKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}
