// v1 search, kept unchanged as the benchmark's baseline (bench/systems.ts) and covered by the v1 tests;
// the tools use src/core/retrieval since v2 and share only its tokeniser and snippet helpers.
// Search over one snapshot (DESIGN 2.5): token overlap per line, boosted when the file's name,
// aliases, slug or description match; exact phrase bonus; ties broken by recency.
import { parseFactLine, parseMemoryFile } from "./format.ts";
import { isMemoryPath, slugOf } from "./paths.ts";
import { isFactStale } from "./staleness.ts";
import { LIMITS, type Provenance, type Snapshot } from "./types.ts";

export interface SearchResult {
  path: string;
  /** 1-based file line; 1 for a frontmatter-level hit. */
  line: number;
  text: string;
  tag: Provenance | null;
  at?: string;
  stale: boolean;
  score: number;
  version: string;
}

export interface SearchOptions {
  prefix?: string;
  limit?: number;
  now: Date;
}

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "do", "does", "for", "from", "has", "have", "how", "i",
  "in", "is", "it", "its", "me", "my", "of", "on", "or", "our", "the", "their", "this", "that", "to", "was",
  "we", "what", "when", "where", "which", "who", "why", "with", "you", "your",
]);

/** Stems worked out so far: memory uses a few thousand different words, many of them hundreds of times. Emptied when full. */
const stems = new Map<string, string>();
const MAX_STEMS = 50_000;

/** Light English stemming so plural and -ing/-ed variants ("meetings", "meeting") line up. */
export function stem(word: string): string {
  let s = stems.get(word);
  if (s === undefined) {
    s = stemOf(word);
    if (stems.size >= MAX_STEMS) stems.clear();
    stems.set(word, s);
  }
  return s;
}

function stemOf(word: string): string {
  let w = word;
  // Plurals first, then verb endings, so "meetings" and "meeting" both give "meet".
  if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && /(?:ches|shes|sses|xes|zes)$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !/(?:ss|us|is)$/.test(w)) w = w.slice(0, -1);
  const before = w;
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  // Collapse a doubled final consonant left by -ing/-ed ("running" to "run").
  if (w !== before && /([b-df-hj-np-tv-z])\1$/.test(w)) w = w.slice(0, -1);
  return w;
}

/**
 * Replaces each HTML comment with a space, like `.replace(/<!--[\s\S]*?-->/g, " ")` but in linear
 * time: that regex rescans to the end of the text for every unclosed `<!--`.
 */
export function stripHtmlComments(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = text.indexOf("<!--", from);
    if (open === -1) break;
    const close = text.indexOf("-->", open + 4);
    if (close === -1) break; // No later opener can close either.
    out += `${text.slice(from, open)} `;
    from = close + 3;
  }
  return out + text.slice(from);
}

/** Lowercases, strips punctuation, drops stop words and stems. */
export function tokenise(text: string): string[] {
  return tokensOf(
    stripHtmlComments(text.toLowerCase())
      .replace(/'s\b/g, "")
      .split(/[^\p{L}\p{N}]+/u),
  );
}

function tokensOf(words: string[]): string[] {
  const out: string[] = [];
  for (const w of words) if (w.length > 0 && !STOPWORDS.has(w)) out.push(stem(w));
  return out;
}

/** The phrase a text is compared by (lowercase words with single spaces), its words and tokenise(text), reading the text once where that gives the same. */
export function phraseAndTokens(text: string): { phrase: string; words: string[]; tokens: string[] } {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const phrase = words.join(" ");
  // tokenise leaves out comments and a possessive 's, which the phrase keeps.
  const plain = !text.includes("<!--") && !/'s/i.test(text);
  return { phrase, words, tokens: plain ? tokensOf(words) : tokenise(text) };
}

function phraseOf(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

interface Candidate extends SearchResult {
  sortDate: string;
  /** 1 when the line contains the exact query phrase (multi-token queries only), else 0. */
  tier: number;
  /** Weighted share of the query matched, 0..1. */
  coverage: number;
}

interface LineEntry {
  path: string;
  line: number;
  text: string;
  tokens: Set<string>;
  tag: Provenance | null;
  at?: string;
  stale: boolean;
  version: string;
  sortDate: string;
  /** Query tokens matched by the file's name, slug or aliases (count toward coverage). */
  nameTokens: Set<string>;
  metaBoost: number;
  metaPhrase: boolean;
  /** True for a file-level hit built from frontmatter when no body line matched. */
  fileLevel?: boolean;
}

/** Snippet window size, in characters, including any ellipses. */
export const SNIPPET_CHARS = 240;
const ELLIPSIS = "\u2026";
/** Multi-token queries drop lines below this weighted coverage of the query. */
const MIN_COVERAGE = 0.5;
/** Multi-token queries drop lines scoring below this share of the top result. */
const MIN_RELATIVE_SCORE = 0.35;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Index and length of the first match: the exact phrase if present, else the earliest query token. */
function firstMatch(text: string, phrases: string[], qTokens: string[]): { index: number; length: number } {
  const lower = text.toLowerCase();
  let best = { index: -1, length: 0 };
  for (const p of phrases) {
    const q = p.trim().toLowerCase();
    if (q.length === 0 || !lower.includes(q)) continue;
    const m = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(q)}(?![\\p{L}\\p{N}])`, "u").exec(lower);
    if (m && (best.index < 0 || m.index < best.index)) best = { index: m.index, length: q.length };
  }
  if (best.index >= 0) return best;
  for (const t of qTokens) {
    // Cheaper than a pattern, and most tokens of a query are not in every line.
    if (!lower.includes(t)) continue;
    const m = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(t)}[\\p{L}\\p{N}]*`, "u").exec(lower);
    if (m && (best.index < 0 || m.index < best.index)) best = { index: m.index, length: m[0].length };
  }
  return best.index < 0 ? { index: 0, length: 0 } : best;
}

/**
 * A window of at most `max` characters centred on the first match, with an ellipsis at each cut.
 * Lines that fit are returned whole; memory_read gives the full line.
 */
export function snippetAround(
  text: string,
  query: string | string[],
  qTokens: string[],
  max = SNIPPET_CHARS,
): string {
  if (text.length <= max) return text;
  const { index, length } = firstMatch(text, Array.isArray(query) ? query : [query], qTokens);
  const body = max - 2; // room for both ellipses
  const matchLen = Math.min(length, body);
  let start = Math.max(0, index - Math.floor((body - matchLen) / 2));
  let end = Math.min(text.length, start + body);
  start = Math.max(0, end - body);
  // Prefer cutting at a space, as long as the match stays inside the window.
  if (start > 0) {
    const sp = text.indexOf(" ", start);
    if (sp > start && sp < index && sp - start < 20) start = sp + 1;
  }
  if (end < text.length) {
    const sp = text.lastIndexOf(" ", end);
    if (sp > index + matchLen && end - sp < 20) end = sp;
  }
  return `${start > 0 ? ELLIPSIS : ""}${text.slice(start, end).trim()}${end < text.length ? ELLIPSIS : ""}`;
}

export interface AliasConcept {
  /** Internal token standing for the whole group, e.g. "\u0000alias:0". */
  id: string;
  /** Normalised phrases that mean the same thing (a file's name and its aliases). */
  members: string[];
}

/**
 * Every memory file's name and aliases form a synonym group, so a file named "Entrepreneur First"
 * with `aliases: [EF]` makes either term find both. Groups that appear in the query (as whole words,
 * longest first) are replaced by one concept token each; the rest of the query is searched as words.
 */
export function expandAliases(snapshot: Snapshot, qPhrase: string): { concepts: AliasConcept[]; rest: string } {
  const groups: string[][] = [];
  for (const file of snapshot.files) {
    if (!isMemoryPath(file.path)) continue;
    const fm = parseMemoryFile(file.content).frontmatter;
    const members = [...new Set([fm.name, ...fm.aliases].map(phraseOf).filter((m) => m.length > 0))];
    if (members.length >= 2) groups.push(members);
  }
  let rest = ` ${qPhrase} `;
  const concepts: AliasConcept[] = [];
  const candidates = groups
    .flatMap((members, g) => members.map((m) => ({ m, g })))
    .sort((a, b) => b.m.length - a.m.length);
  const byGroup = new Map<number, AliasConcept>();
  for (const { m, g } of candidates) {
    if (!rest.includes(` ${m} `)) continue;
    rest = rest.split(` ${m} `).join(" ");
    if (!byGroup.has(g)) {
      const concept = { id: `\u0000alias:${concepts.length}`, members: groups[g]! };
      byGroup.set(g, concept);
      concepts.push(concept);
    }
  }
  return { concepts, rest: rest.trim() };
}

/**
 * Ranked matching lines across all memory files in the snapshot. Eval logs and non-memory files are ignored.
 *
 * Ranking: each query token is weighted by its rarity across the searched lines (idf = ln(1 + N / df)),
 * lines containing the exact phrase rank above all others, and multi-token queries drop weak matches
 * (weighted coverage below 0.5, or score below 35% of the top result). Fewer than `limit` results are
 * returned when fewer pass. Long lines come back as a snippet around the first match.
 */
export function searchSnapshot(snapshot: Snapshot, query: string, opts: SearchOptions): SearchResult[] {
  const qPhrase = phraseOf(query);
  const { concepts, rest } = expandAliases(snapshot, qPhrase);
  const wordTokens = [...new Set(tokenise(rest))];
  const qTokens = [...wordTokens, ...concepts.map((c) => c.id)];
  if (qTokens.length === 0) return [];
  // Phrases to centre snippets on: the query itself, then every alias of a matched concept.
  const snippetPhrases = [query, ...concepts.flatMap((c) => c.members)];
  const conceptsIn = (phrase: string): string[] => {
    const padded = ` ${phrase} `;
    return concepts.filter((c) => c.members.some((m) => padded.includes(` ${m} `))).map((c) => c.id);
  };
  const limit = Math.max(1, Math.min(opts.limit ?? LIMITS.defaultSearchResults, LIMITS.maxSearchResults));

  // Pass 1: every searchable line in scope, with its tokens.
  const lines: LineEntry[] = [];
  const fileLevel: LineEntry[] = [];
  for (const file of snapshot.files) {
    if (!isMemoryPath(file.path)) continue;
    if (opts.prefix && !file.path.startsWith(opts.prefix)) continue;
    const parsed = parseMemoryFile(file.content);
    const fm = parsed.frontmatter;

    const nameSet = new Set([
      ...tokenise(fm.name),
      ...tokenise(slugOf(file.path)),
      ...fm.aliases.flatMap(tokenise),
      ...[fm.name, ...fm.aliases].flatMap((x) => conceptsIn(phraseOf(x))),
    ]);
    const descSet = new Set([...tokenise(fm.description), ...conceptsIn(phraseOf(fm.description))]);
    let metaBoost = 0;
    const nameTokens = new Set<string>();
    const metaTokens = new Set<string>();
    for (const t of qTokens) {
      if (nameSet.has(t)) {
        metaBoost += 1.5;
        nameTokens.add(t);
        metaTokens.add(t);
      } else if (descSet.has(t)) {
        metaBoost += 0.5;
        metaTokens.add(t);
      }
    }
    const metaPhrase =
      qTokens.length > 1 && [fm.name, fm.description, ...fm.aliases].some((x) => phraseOf(x).includes(qPhrase));

    const factsByLine = new Map(parsed.facts.map((f) => [f.line, f]));
    const bodyLines = parsed.body.split("\n");
    const offset = file.content.split("\n").length - bodyLines.length;
    let inFence = false;
    const before = lines.length;
    bodyLines.forEach((raw, i) => {
      if (/^\s{0,3}(```|~~~)/.test(raw)) {
        inFence = !inFence;
        return;
      }
      const lineNo = offset + i + 1;
      const trimmed = raw.trim();
      if (!trimmed || /^#{1,6}\s/.test(trimmed)) return;
      const fact = factsByLine.get(lineNo) ?? (inFence ? null : parseFactLine(raw, lineNo));
      const text = fact?.text ?? trimmed;
      const at = fact?.at;
      lines.push({
        path: file.path,
        line: lineNo,
        text,
        tokens: new Set([...tokenise(text), ...conceptsIn(phraseOf(text))]),
        tag: fact?.tag ?? null,
        ...(at ? { at } : {}),
        stale: isFactStale({ at }, fm, file.path, opts.now),
        version: file.version,
        sortDate: at ?? fm.updated ?? "",
        nameTokens,
        metaBoost,
        metaPhrase,
      });
    });
    const fileLines = lines.slice(before);
    if (metaTokens.size > 0 && !fileLines.some((l) => qTokens.some((t) => l.tokens.has(t)))) {
      fileLevel.push({
        path: file.path,
        line: 1,
        text: fm.description || fm.name || slugOf(file.path),
        tokens: metaTokens,
        tag: null,
        stale: isFactStale({}, fm, file.path, opts.now),
        version: file.version,
        sortDate: fm.updated ?? "",
        nameTokens,
        metaBoost,
        metaPhrase,
        fileLevel: true,
      });
    }
  }

  // Rarity weights over the searched lines. Tokens found nowhere cannot discriminate and are left out.
  const n = Math.max(1, lines.length);
  const weight = new Map<string, number>();
  for (const t of qTokens) {
    let df = 0;
    for (const l of lines) if (l.tokens.has(t) || l.nameTokens.has(t)) df++;
    if (df > 0) weight.set(t, Math.log(1 + n / df));
  }
  for (const l of fileLevel) for (const t of l.tokens) if (!weight.has(t)) weight.set(t, Math.log(1 + n));
  const totalWeight = [...weight.values()].reduce((a, b) => a + b, 0);
  const multiToken = weight.size > 1;

  // Pass 2: score lines that match at least one query token in their own text.
  const out: Candidate[] = [];
  for (const l of [...lines, ...fileLevel]) {
    let own = 0;
    let covered = 0;
    for (const [t, w] of weight) {
      if (l.tokens.has(t)) {
        own += w;
        covered += w;
      } else if (l.nameTokens.has(t)) {
        covered += w; // the file is about this term, so the line counts as covering it
      }
    }
    if (own === 0) continue;
    const coverage = totalWeight > 0 ? covered / totalWeight : 0;
    const tier = qPhrase.includes(" ") && !l.fileLevel && ` ${phraseOf(l.text)} `.includes(` ${qPhrase} `) ? 1 : 0;
    const meta = l.metaBoost * 0.25 + (l.metaPhrase ? 0.5 : 0);
    const score = own + coverage + meta;
    out.push({
      path: l.path,
      line: l.line,
      text: snippetAround(l.text, snippetPhrases, wordTokens),
      tag: l.tag,
      ...(l.at ? { at: l.at } : {}),
      stale: l.stale,
      score: Math.round(score * 100) / 100,
      version: l.version,
      sortDate: l.sortDate,
      tier,
      coverage,
    });
  }

  out.sort(
    (a, b) =>
      b.tier - a.tier ||
      b.score - a.score ||
      (a.sortDate < b.sortDate ? 1 : a.sortDate > b.sortDate ? -1 : 0) ||
      a.path.localeCompare(b.path) ||
      a.line - b.line,
  );

  let kept = out;
  if (multiToken && out.length > 0) {
    const top = out[0]!.score;
    kept = out.filter((c) => c.tier === 1 || (c.coverage >= MIN_COVERAGE && c.score >= MIN_RELATIVE_SCORE * top));
  }
  return kept.slice(0, limit).map(({ sortDate: _s, tier: _t, coverage: _c, ...r }) => r);
}
