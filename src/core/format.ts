// Memory file format (DESIGN 2.2): YAML frontmatter, then one fact per line with a provenance tag.
import YAML from "yaml";
import { isIsoDate } from "./temporal.ts";
import { LIMITS, MemoryError, type FactLine, type Frontmatter, type ParsedMemoryFile, type Provenance } from "./types.ts";

export const PROVENANCE_TAGS: readonly Provenance[] = ["stated", "inferred", "observed"];

const KNOWN_KEYS = new Set(["name", "description", "aliases", "sources", "updated", "review_after"]);
const BULLET = /^\s*[-*+]\s+/;
export const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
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
export const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
export const FENCE = /^\s{0,3}(```|~~~)/;

export function emptyFrontmatter(): Frontmatter {
  return { name: "", description: "", aliases: [], sources: [], extra: {} };
}

/** A frontmatter value as text: strings as they are, numbers and booleans in decimal, dates as YYYY-MM-DD, anything else "". */
export function asString(v: unknown): string {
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
  if ((lines[0] ?? "").replace(/^\uFEFF|\r$/g, "") !== "---") return { yaml: null, body: src, bodyStartLine: 1 };
  for (let i = 1; i < lines.length; i++) {
    const l = (lines[i] ?? "").replace(/\r$/, "");
    if (l === "---" || l === "...") {
      return { yaml: lines.slice(1, i).join("\n"), body: lines.slice(i + 1).join("\n"), bodyStartLine: i + 2 };
    }
  }
  // Unclosed frontmatter: treat the whole file as body.
  return { yaml: null, body: src, bodyStartLine: 1 };
}

/**
 * Metadata a fact line can carry in its trailing comment (DESIGN 2.2 and 7.2), in the order
 * formatFactLine writes them. by and at are v1; the rest are v2 temporal fields.
 */
export interface FactMeta {
  by?: string;
  at?: string;
  id?: string;
  key?: string;
  from?: string;
  until?: string;
  supersedes?: string;
  superseded_by?: string;
}

const DATE = "\\d{4}-\\d{2}-\\d{2}";
const META_PATTERNS: Record<keyof FactMeta, RegExp> = {
  by: /(?:^|\s)by:\s*([^\s]+)/,
  at: new RegExp(`(?:^|\\s)at:\\s*(${DATE})`),
  id: /(?:^|\s)id:\s*(L[0-9a-z]{4,16}(?:-\d{1,4})?)(?![\w-])/,
  key: /(?:^|\s)key:\s*([a-z0-9][a-z0-9._-]{0,99})(?![\w-])/,
  from: new RegExp(`(?:^|\\s)from:\\s*(${DATE})(?![\\w-])`),
  until: new RegExp(`(?:^|\\s)until:\\s*(${DATE})(?![\\w-])`),
  supersedes: /(?:^|\s)supersedes:\s*(L[0-9a-z]{4,16}(?:-\d{1,4})?)(?![\w-])/,
  superseded_by: /(?:^|\s)superseded_by:\s*(L[0-9a-z]{4,16}(?:-\d{1,4})?)(?![\w-])/,
};
export const META_KEYS = Object.keys(META_PATTERNS) as (keyof FactMeta)[];
/** Every "field:value" token whose field is one the reader knows; built from META_KEYS so the two cannot drift. */
const META_FIELD_TOKENS = new RegExp(`(?:^|\\s)(?:${META_KEYS.join("|")}):\\s*\\S*`, "g");

function parseMeta(comment: string): FactMeta {
  const out: FactMeta = {};
  for (const k of META_KEYS) {
    const m = META_PATTERNS[k].exec(comment);
    if (m?.[1]) out[k] = m[1];
  }
  return out;
}

/**
 * Fields whose values have a fixed grammar. The tolerant reader skips a value outside it (or reads
 * only its valid start), so a write that sent one would be stored as something else; strict
 * parsing refuses it instead.
 */
type StrictField = "id" | "supersedes" | "superseded_by" | "at" | "from" | "until";
const STRICT_TOKEN = /(?:^|\s)(id|supersedes|superseded_by|at|from|until):\s*(\S*)/g;
const LINE_ID_VALUE = /^L[0-9a-z]{4,16}(?:-\d{1,4})?$/;
const DATE_VALUE = /^\d{4}-\d{2}-\d{2}$/;

/** The first id, supersedes, superseded_by, at, from or until token in a comment whose value is malformed. */
function malformedMeta(comment: string): { field: StrictField | "key" | "by"; value: string; problem: string; hint: string } | null {
  // A field written twice is ambiguous to a reader (the parser takes the first); refuse it on write. Empty values are
  // reported by the per-field checks below, so a bare "by:" is not mistaken for a repeat.
  const seen = new Set<string>();
  for (const m of comment.matchAll(/(?:^|\s)(id|supersedes|superseded_by|at|from|until|key|by):/g)) {
    const field = m[1] as StrictField | "key" | "by";
    if (seen.has(field)) {
      return {
        field,
        value: "",
        problem: `${field}: appears twice in one comment`,
        hint: `Keep one ${field}: per line. If this comment is not line metadata, reword it so it does not contain "${field}:".`,
      };
    }
    seen.add(field);
  }
  // by: is set by the server; an empty value, or one that swallows the next field, is a mistake.
  const by = /(?:^|\s)by:\s*(\S*)/.exec(comment);
  if (by && (!by[1] || !/^[A-Za-z0-9._@-]+$/.test(by[1]) || by[1].includes("--"))) {
    return {
      field: "by",
      value: by[1] ?? "",
      problem: by[1] ? `by:${by[1]} is not a client name` : "by: has no value",
      hint: "Leave by: out; the server sets it.",
    };
  }
  // A key: the reader would not accept is dropped silently on read, so the caller's key would be lost.
  const key = /(?:^|\s)key:\s*(\S*)/.exec(comment);
  if (key && !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(key[1] ?? "")) {
    const value = key[1] ?? "";
    return {
      field: "key",
      value,
      problem: value ? `key:${value} is not a valid key` : "key: has no value",
      hint: `Write key: in lowercase letters, digits, dots, underscores or hyphens, starting with a letter or digit, e.g. key:snoozly.launch. If this comment is not line metadata, reword it so it does not contain "key:".`,
    };
  }
  for (const m of comment.matchAll(STRICT_TOKEN)) {
    const field = m[1] as StrictField;
    const value = m[2] ?? "";
    const notMeta = `If this comment is not line metadata, reword it so it does not contain "${field}:".`;
    if (field === "id" || field === "supersedes" || field === "superseded_by") {
      if (LINE_ID_VALUE.test(value)) continue;
      return {
        field,
        value,
        problem: value ? `${field}:${value} is not a valid line id` : `${field}: has no value`,
        hint: `Write ${field}: as a line id: L, then 4 to 16 lowercase letters or digits, optionally with a suffix of a hyphen and 1 to 4 digits, e.g. ${field}:L6c1d2885 or ${field}:L6c1d2885-2. ${notMeta}`,
      };
    }
    if (DATE_VALUE.test(value) && isIsoDate(value)) continue;
    return {
      field,
      value,
      problem: !value ? `${field}: has no value` : DATE_VALUE.test(value) ? `${field}:${value} is not a real date` : `${field}:${value} is not a date written as YYYY-MM-DD`,
      hint: `Write ${field}: as a real calendar date, YYYY-MM-DD, e.g. ${field}:2026-12-01. ${notMeta}`,
    };
  }
  return null;
}

/** Throws INVALID_FORMAT when a trailing comment carries a malformed id, supersedes, superseded_by, at, from or until. */
function assertMetaGrammar(comment: string, line?: number): void {
  const bad = malformedMeta(comment);
  if (!bad) return;
  const where = line === undefined ? "" : `Line ${line}: `;
  throw new MemoryError("INVALID_FORMAT", `${where}${bad.problem}.`, {
    hint: bad.hint,
    details: { ...(line === undefined ? {} : { line }), field: bad.field, value: bad.value },
  });
}

/**
 * The metadata fields a fact line's trailing comment carries, exactly as parseFactLine reads them
 * ({} when there is no metadata comment). Unlike FactLine it tells an explicit id: apart from a
 * computed one, so memory_append can refuse fields the server owns.
 */
export function factLineMeta(raw: string): FactMeta {
  const m = trailingComment(raw.replace(/\r$/, ""));
  return m ? parseMeta(m.body) : {};
}

/** Normalised topic key, e.g. "Snoozly Launch Date" gives "snoozly-launch-date"; null when nothing is left. */
export function normaliseKey(raw: string): string | null {
  const k = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^a-z0-9]+|[-._]+$/g, "")
    .slice(0, 100);
  return k.length > 0 ? k : null;
}

/** FNV-1a, 32 bit: small, synchronous and identical in Workers and Node. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  // Plain ASCII is its own UTF-8.
  let i = 0;
  for (let c; i < text.length && (c = text.charCodeAt(i)) < 0x80; i++) h = Math.imul(h ^ c, 0x01000193) >>> 0;
  if (i === text.length) return h;
  const bytes = new TextEncoder().encode(text.slice(i));
  for (const b of bytes) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Stable line id (DESIGN 7.2): "L" + 8 hex chars of FNV-1a over the fact text (normalised like
 * factKey) and its at: date. Metadata changes (until, superseded_by) keep the id; editing the text
 * makes a new fact with a new id. An explicit id: in the comment always wins.
 */
export function computeLineId(text: string, at?: string): string {
  return `L${fnv1a(`${factKey(text)}\u0000${at ?? ""}`).toString(16).padStart(8, "0")}`;
}

/**
 * Parses one body line as a fact. Accepts "- [tag] text", "[tag] text" (no bullet) and
 * untagged bullets ("- text", tag null). Returns null for headings, blank lines and paragraph text.
 * With strict (write time), a trailing comment whose id, supersedes, superseded_by, at, from or
 * until value is malformed throws INVALID_FORMAT; without it (read time) such a value is ignored.
 */
export function parseFactLine(raw: string, line: number, section?: string, opts: ParseOptions = {}): FactLine | null {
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
  let meta: FactMeta = {};
  const m = trailingComment(rest);
  if (m) {
    if (opts.strict) assertMetaGrammar(m.body, line);
    const parsed = parseMeta(m.body);
    if (Object.keys(parsed).length > 0) {
      meta = parsed;
      rest = rest.slice(0, m.index);
    }
  }
  const text = rest.trim();
  if (!text) return null;
  const fact: FactLine = { line, raw: clean, text, tag, id: meta.id ?? computeLineId(text, meta.at) };
  if (meta.by) fact.by = meta.by;
  if (meta.at) fact.at = meta.at;
  if (meta.key) fact.key = meta.key;
  if (meta.from) fact.from = meta.from;
  if (meta.until) fact.until = meta.until;
  if (meta.supersedes) fact.supersedes = meta.supersedes;
  if (meta.superseded_by) fact.supersededBy = meta.superseded_by;
  if (section) fact.section = section;
  return fact;
}

export interface ParseOptions {
  /**
   * Write-time parsing: throw INVALID_FORMAT on malformed YAML frontmatter, and on a fact line whose trailing comment
   * has a malformed id, supersedes, superseded_by, at, from or until, instead of falling back to defaults or ignoring it.
   */
  strict?: boolean;
}

/**
 * Frontmatter and body only, without fact parsing: for documents and file metadata, whose body is
 * plain text. The body is returned exactly as stored (CRLF read as LF), so a document reads back as saved.
 * Broken frontmatter gives defaults, as in parseMemoryFile.
 */
export function parseFrontmatterAndBody(text: string): { frontmatter: Frontmatter; body: string; bodyStartLine: number } {
  const { yaml, body, bodyStartLine } = splitFrontmatter(text.replace(/\r\n/g, "\n"));
  let frontmatter = emptyFrontmatter();
  if (yaml !== null) {
    try {
      frontmatter = toFrontmatter(YAML.parse(yaml, { logLevel: "error" }));
    } catch {
      // Tolerant: defaults.
    }
  }
  return { frontmatter, body, bodyStartLine };
}

/**
 * Tolerant parser. Missing or broken frontmatter gives defaults (name ""), unknown keys go to extra,
 * fact lines are collected with their 1-based file line number and nearest heading. strict is for
 * writes: see ParseOptions.
 */
export function parseMemoryFile(text: string, opts: ParseOptions = {}): ParsedMemoryFile {
  const { yaml, body, bodyStartLine } = splitFrontmatter(text.replace(/\r\n/g, "\n"));
  let frontmatter = emptyFrontmatter();
  if (yaml !== null) {
    try {
      frontmatter = toFrontmatter(YAML.parse(yaml, { logLevel: "error" }));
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
    const fact = parseFactLine(raw, bodyStartLine + i, section, opts);
    if (fact) facts.push(fact);
  });
  // Ids are unique within a file: a repeated id (same text and date, or a claimed id:) gets "-2", "-3"..., the
  // first suffix that no line in the file already uses, so a suffixed id can never equal another line's id.
  const reserved = new Set(facts.map((f) => f.id));
  const first = new Set<string>();
  const used = new Set<string>();
  // Per base id, where the last repeat stopped: ids only come in, so what was taken before still is.
  const next = new Map<string, number>();
  for (const f of facts) {
    if (!first.has(f.id)) {
      first.add(f.id);
      used.add(f.id);
      continue;
    }
    // Suffix the base id, so a repeated "L...-2" becomes "L...-3", never the out-of-grammar "L...-2-2".
    const base = f.id.replace(/-\d{1,4}$/, "");
    let n = next.get(base) ?? 2;
    while (reserved.has(`${base}-${n}`) || used.has(`${base}-${n}`)) n++;
    f.id = `${base}-${n}`;
    next.set(base, n);
    used.add(f.id);
  }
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

/**
 * Formats a fact line: "- [tag] text <!-- by:client at:YYYY-MM-DD -->", plus any v2 temporal fields
 * in a fixed order (id, key, from, until, supersedes, superseded_by). Lines without v2 fields are
 * byte-identical to v1.
 */
export function formatFactLine(text: string, tag: Provenance, meta: FactMeta & { by: string; at: string }): string {
  const parts = META_KEYS.filter((k) => meta[k]).map((k) => `${k}:${meta[k]}`);
  return `- [${tag}] ${text.trim()} <!-- ${parts.join(" ")} -->`;
}

const TAG_HINT =
  'Start each line with a provenance tag: [stated] (the user said it), [inferred] (you concluded it) or [observed] (from evidence such as tests or outcomes), e.g. "- [stated] Alex Example prefers morning meetings."';

/**
 * Characters that some viewers or tools treat as a line break: \n, \r, NEL, the Unicode line and paragraph
 * separators, vertical tab, form feed, U+001C to U+001E and NUL. A single fact line or a description must hold none.
 */
const BREAKS = "\\u0085\\u2028\\u2029\\v\\f\\x1c-\\x1e\\0";
export const DROPPED_WORDS_HINT = "Put words in the fact before the comment; keep the <!-- --> comment for metadata fields only.";

/**
 * Words in a fact line that the reader would not keep: when the line's comment is read as metadata, everything in it
 * that is not a metadata field (including the text between two comments, since the comment runs from the first
 * "<!--") drops out of the fact. Returns those words, or null when nothing is lost.
 */
export function droppedCommentWords(line: string): string | null {
  const trimmed = line.trim();
  const comment = trailingComment(trimmed);
  const fact = parseFactLine(trimmed, 1);
  if (!comment || !fact || fact.text.includes("<!--")) return null;
  const leftover = comment.body.replace(META_FIELD_TOKENS, " ").trim();
  return leftover || null;
}

export type FrontmatterProblem =
  | { field: string; problem: "not plain" | "line break" | "comment" | "not a date" }
  | { field: string; problem: "unparseable"; error: string }
  | { field: string; problem: "rewritten"; written: string; stored: string };

/**
 * Problems with the frontmatter as written, which the server would otherwise drop or rewrite when it stores the
 * file: the block must be a map of plain values; name, description, updated and review_after must be single values
 * (review_after a YYYY-MM-DD date) and aliases and sources single values or lists of them; any value must be plain
 * text, a number, true or false, null, a list or a plain map, with no YAML tag (such as !!binary, which decodes to
 * something the privacy filter cannot read); a number or true/false must be written as it would be stored (1.10 or
 * 0x1F would come back as 1.1 or 31); no YAML comments, which are not kept; no __proto__ key; and no line-break
 * character in a key or value. field is "" when the problem is with the block as a whole.
 */
export function frontmatterProblem(text: string): FrontmatterProblem | null {
  const { yaml } = splitFrontmatter(text.replace(/\r\n/g, "\n"));
  if (yaml === null) return null;
  let doc: YAML.Document.Parsed;
  // A block that does not parse is a problem too: append and supersede read frontmatter leniently and would
  // otherwise replace it with defaults.
  try {
    doc = YAML.parseDocument(yaml, { logLevel: "error" });
  } catch (err) {
    return { field: "", problem: "unparseable", error: (err as Error).message.split("\n")[0] ?? "" };
  }
  if (doc.errors.length > 0) return { field: "", problem: "unparseable", error: doc.errors[0]?.message.split("\n")[0] ?? "" };
  if (typeof doc.commentBefore === "string" || typeof doc.comment === "string") return { field: "", problem: "comment" };
  const data: unknown = doc.toJS();
  if (data === null || data === undefined) return null;
  if (!isPlainMap(data) || !YAML.isMap(doc.contents)) return { field: "", problem: "not plain" };
  const topKeys = mapKeyProblem(doc.contents);
  if (topKeys) return { field: topKeys.field, problem: "not plain" };
  for (const pair of doc.contents.items) {
    const field = YAML.isScalar(pair.key) ? (pair.key.source ?? String(pair.key.value)) : "";
    const p = nodeProblem(pair.key) ?? nodeProblem(pair.value);
    if (p) return { field, ...p };
  }
  const isSingle = (v: unknown): boolean =>
    v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v instanceof Date;
  const visit = (v: unknown): "not plain" | "line break" | null => {
    if (typeof v === "string") return LINE_BREAK_CHARS.test(v) ? "line break" : UNPLAIN_CHAR.test(v) ? "not plain" : null;
    if (isSingle(v)) return null;
    if (Array.isArray(v)) {
      for (const x of v) {
        const p = visit(x);
        if (p) return p;
      }
      return null;
    }
    if (isPlainMap(v)) {
      for (const [k, x] of Object.entries(v)) {
        if (k === "__proto__") return "not plain";
        if (LINE_BREAK_CHARS.test(k)) return "line break";
        if (UNPLAIN_CHAR.test(k)) return "not plain";
        const p = visit(x);
        if (p) return p;
      }
      return null;
    }
    return "not plain";
  };
  for (const [field, value] of Object.entries(data)) {
    if (LINE_BREAK_CHARS.test(field)) return { field, problem: "line break" };
    if (field === "__proto__" || UNPLAIN_CHAR.test(field)) return { field, problem: "not plain" };
    const p = visit(value);
    if (p) return { field, problem: p };
    const single = ["name", "description", "updated", "review_after"].includes(field);
    const list = field === "aliases" || field === "sources";
    if (single && !isSingle(value)) return { field, problem: "not plain" };
    const item = (v: unknown): boolean => isSingle(v) && v !== null && v !== undefined && v !== "";
    if (list && !isSingle(value) && !(Array.isArray(value) && value.every(item))) return { field, problem: "not plain" };
    if (field === "review_after" && value !== null && value !== undefined && value !== "" && !(typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && isIsoDate(value))) {
      return { field, problem: "not a date" };
    }
  }
  return null;
}

/** A tag, a comment, or a number or true/false the server would store differently, anywhere in this YAML node. */
function nodeProblem(node: unknown): Omit<Extract<FrontmatterProblem, { problem: "rewritten" }>, "field"> | { problem: "not plain" | "comment" } | null {
  if (node === null || node === undefined) return null;
  let found: ReturnType<typeof nodeProblem> = null;
  YAML.visit(node as YAML.Node, (_key, n) => {
    if (!YAML.isNode(n)) return undefined;
    if (n.tag || YAML.isAlias(n) || ("anchor" in n && n.anchor)) {
      found = { problem: "not plain" };
      return YAML.visit.BREAK;
    }
    if (YAML.isMap(n) && mapKeyProblem(n)) {
      found = { problem: "not plain" };
      return YAML.visit.BREAK;
    }
    if (typeof n.commentBefore === "string" || typeof n.comment === "string") {
      found = { problem: "comment" };
      return YAML.visit.BREAK;
    }
    if (YAML.isScalar(n) && (typeof n.value === "number" || typeof n.value === "boolean")) {
      const written = (n.source ?? "").trim();
      const stored = String(n.value);
      if (written !== stored) {
        found = { problem: "rewritten", written, stored };
        return YAML.visit.BREAK;
      }
    }
    return undefined;
  });
  return found;
}

/**
 * A map whose keys would not come back as written: a key that is not plain text or a number (a list, a map, an
 * alias), an empty or null key (~ is stored as ""), or two keys that read as the same text (1 and "1"), where the
 * second would replace the first.
 */
function mapKeyProblem(map: YAML.YAMLMap): { field: string } | null {
  const seen = new Set<string>();
  for (const pair of map.items) {
    const key = pair.key;
    if (!YAML.isScalar(key) || key.value === null || key.value === undefined || key.value === "") return { field: YAML.isScalar(key) ? "" : String(key) };
    const text = String(key.value);
    if (seen.has(text)) return { field: text };
    seen.add(text);
  }
  return null;
}

function isPlainMap(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Half of a UTF-16 surrogate pair on its own (with the u flag, a full pair is one code point and does not match). */
export const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
/**
 * A character a plain one-line value cannot hold as written: a control character other than tab (the serialiser
 * would store it as an escape such as \x01, which also hides the text after it from the privacy filter's word
 * boundaries) or a lone UTF-16 surrogate. Line-break characters are reported separately.
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point of this pattern
export const UNPLAIN_CHAR = /[\x00-\x08\x0e-\x1f\x7f-\x9f]|[\uD800-\uDFFF]/u;

/** Every frontmatter key and string value as YAML decodes it, for the privacy filter (escapes decoded). */
export function frontmatterStrings(text: string): string[] {
  const { yaml } = splitFrontmatter(text.replace(/\r\n/g, "\n"));
  if (yaml === null) return [];
  let data: unknown;
  try {
    data = YAML.parse(yaml, { logLevel: "error" });
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object" && !(v instanceof Date)) {
      for (const [k, x] of Object.entries(v)) {
        out.push(k);
        walk(x);
      }
    }
  };
  walk(data);
  return out;
}

export const LINE_BREAK_CHARS = new RegExp(`[\\r\\n${BREAKS}]`);
/** In whole-file content, where \n and \r\n end lines: any other line-break character. */
export const ODD_LINE_BREAK = new RegExp(`\\r(?!\\n)|[${BREAKS}]`);

/**
 * Normalises a new fact line for append: accepts "- [stated] x" or "[stated] x", adds the bullet and
 * fills in missing "by:"/"at:" metadata. Throws INVALID_FORMAT for missing tags, newlines, over-long lines or a
 * malformed id, supersedes, superseded_by, at, from or until in the comment as sent or as stored.
 */
export function normaliseNewFactLine(raw: string, meta: { by: string; at: string }): string {
  if (typeof raw !== "string") throw new MemoryError("INVALID_FORMAT", "A fact line must be a string.", { hint: TAG_HINT });
  if (LINE_BREAK_CHARS.test(raw)) {
    throw new MemoryError("INVALID_FORMAT", "A fact line must not contain a line break.", {
      hint: "Send each fact as a separate item in lines[].",
    });
  }
  const trimmed = raw.replace(/\s+$/, "").replace(/^\s+/, "");
  const sent = trailingComment(trimmed);
  if (sent) assertMetaGrammar(sent.body);
  const fact = parseFactLine(trimmed, 1);
  const dropped = droppedCommentWords(trimmed);
  if (dropped) {
    throw new MemoryError("INVALID_FORMAT", `The metadata comment has text that would be dropped: "${dropped.slice(0, 80)}".`, {
      hint: DROPPED_WORDS_HINT,
    });
  }
  if (!fact || !fact.tag) {
    throw new MemoryError("INVALID_FORMAT", "The fact line has no provenance tag.", { hint: TAG_HINT });
  }
  const out = formatFactLine(fact.text, fact.tag, {
    by: fact.by ?? meta.by,
    at: fact.at ?? meta.at,
    ...(fact.key ? { key: fact.key } : {}),
    ...(fact.from ? { from: fact.from } : {}),
    ...(fact.until ? { until: fact.until } : {}),
    ...(fact.supersedes ? { supersedes: fact.supersedes } : {}),
    ...(fact.supersededBy ? { superseded_by: fact.supersededBy } : {}),
  });
  // The stored line too: text such as "a <!-- until:x --> b" has no trailing comment as sent, but its
  // comment runs to the one the server appends, so it would be read as metadata once stored.
  const stored = trailingComment(out);
  if (stored) assertMetaGrammar(stored.body);
  // Read back as stored, the line must give the same fact text: a <!-- --> comment inside the text would be read as
  // the start of the metadata once the server appends its own comment, and its words would drop out.
  if (parseFactLine(out, 1)?.text !== fact.text) {
    throw new MemoryError("INVALID_FORMAT", "A <!-- --> comment inside the fact would be read as metadata once stored, and its words would be lost.", {
      hint: "Remove the comment, or put its words in the fact; keep a <!-- --> comment only at the end, for metadata fields.",
    });
  }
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

const INDENTED = /^(?: {2,}|\t)/;

function indentOf(line: string): number {
  return (/^\s*/.exec(line)?.[0] ?? "").replaceAll("\t", "    ").length;
}

/** Whether a line starts an item of its own: a bullet, a numbered item, or a tagged fact without a bullet. */
export function startsItem(line: string): boolean {
  return LIST_ITEM.test(line) || TAG.test(line.trim());
}

/** Indexes of the indented lines that carry on the sentence of the item at `index`. Blank lines between them are skipped. */
export function wrappedLines(lines: readonly string[], index: number): number[] {
  const out: number[] = [];
  for (let i = index + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    if (!INDENTED.test(line) || startsItem(line) || HEADING.test(line) || FENCE.test(line)) break;
    out.push(i);
  }
  return out;
}

/**
 * Index after everything that belongs to the item at `index`: its wrapped lines, and the sub-items and closed code
 * blocks indented below it. A line put or left anywhere before that would take them over. Below a blank line, text no
 * deeper than a sub-item itself belongs to the item above that one.
 */
export function itemEnd(lines: readonly string[], index: number): number {
  const own = indentOf(lines[index]!);
  const deeper = own + 2;
  let end = index + 1;
  let inFence = false;
  for (let i = end; i < lines.length; i++) {
    const line = lines[i]!;
    if (FENCE.test(line)) {
      if (!inFence && indentOf(line) < deeper) break;
      inFence = !inFence;
    } else if (!inFence) {
      if (!line.trim()) continue;
      if (HEADING.test(line)) break;
      if (indentOf(line) < deeper && (startsItem(line) || !INDENTED.test(line))) break;
      if (indentOf(line) <= own && !lines[i - 1]!.trim()) break;
    }
    if (!inFence) end = i + 1;
  }
  return end;
}

/**
 * Whether the item at `index` has more text below it: its own further lines, or a line directly under it that is no
 * item, heading or fence. That line may finish the sentence or be a label for what follows, and nothing here tells
 * which, so use this only to leave an item alone, never to decide where a line goes.
 */
export function textBelow(lines: readonly string[], index: number): boolean {
  const next = lines[index + 1] ?? "";
  return itemEnd(lines, index) > index + 1 || (next.trim() !== "" && !startsItem(next) && !HEADING.test(next) && !FENCE.test(next));
}

/** 1-based file line where the body starts (1 when there is no frontmatter), for mapping body lines to file lines. */
export function bodyStartLine(text: string): number {
  return splitFrontmatter(text).bodyStartLine;
}

/** Comparison key for duplicate facts: text only, ignoring tag, metadata, case and spacing. */
export function factKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Where a list item stands. Two items stand in the same place when their `id` is equal, for one state of the file. */
export interface Place {
  id: string;
  /** The heading or label above it, in words; "" when there is none. */
  label: string;
}

/**
 * The place of a list item at `index` (or of one put there, with that indent): the nearest heading or unindented label
 * above it, and the item it is indented under. The same words in two places can be about two things: "The launch is on
 * 9 May 2027." under Germany and under France. `start` is the first line after the frontmatter.
 */
export function placeOf(lines: readonly string[], index: number, start = 0, indent = indentOf(lines[index]!)): Place {
  let inFence = false;
  let at = -1;
  let above: Array<{ index: number; indent: number }> = [];
  for (let i = start; i < index; i++) {
    const line = lines[i]!;
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line.trim()) continue;
    if (startsItem(line)) {
      const own = indentOf(line);
      above = above.filter((p) => own >= p.indent + 2);
      above.push({ index: i, indent: own });
    } else if (HEADING.test(line) || !INDENTED.test(line)) {
      at = i;
      above = [];
    }
  }
  const parent = above.filter((p) => indent >= p.indent + 2).at(-1);
  const label = at < 0 ? "" : (HEADING.exec(lines[at]!)?.[2] ?? lines[at]!.trim());
  return { id: `${at}/${parent?.index ?? ""}`, label: label.slice(0, 100) };
}

/** The place in words: under "France", or at the top of the file. */
export function placeText(p: Place): string {
  return p.label ? `under "${p.label}"` : "at the top of the file";
}

/** Every line but those with these ids still has its id and text. */
export function othersKept(before: readonly FactLine[], after: readonly FactLine[], ids: readonly string[]): boolean {
  const now = new Map(after.map((f) => [f.id, f.raw]));
  return before.every((f) => ids.includes(f.id) || now.get(f.id) === f.raw);
}
