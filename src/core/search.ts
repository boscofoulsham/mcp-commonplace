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

/** Light English stemming so plural and -ing/-ed variants ("meetings", "meeting") line up. */
export function stem(word: string): string {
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
  const words = stripHtmlComments(text.toLowerCase())
    .replace(/'s\b/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0 && !STOPWORDS.has(w));
  return words.map(stem);
}

function phraseOf(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

interface Candidate extends SearchResult {
  sortDate: string;
}

/** Ranked matching lines across all memory files in the snapshot. Eval logs and non-memory files are ignored. */
export function searchSnapshot(snapshot: Snapshot, query: string, opts: SearchOptions): SearchResult[] {
  const qTokens = [...new Set(tokenise(query))];
  if (qTokens.length === 0) return [];
  const qPhrase = phraseOf(query);
  const limit = Math.max(1, Math.min(opts.limit ?? LIMITS.defaultSearchResults, LIMITS.maxSearchResults));
  const out: Candidate[] = [];

  for (const file of snapshot.files) {
    if (!isMemoryPath(file.path)) continue;
    if (opts.prefix && !file.path.startsWith(opts.prefix)) continue;
    const parsed = parseMemoryFile(file.content);
    const fm = parsed.frontmatter;

    const nameTokens = new Set([...tokenise(fm.name), ...tokenise(slugOf(file.path)), ...fm.aliases.flatMap(tokenise)]);
    const descTokens = new Set(tokenise(fm.description));
    let metaBoost = 0;
    let metaMatched = 0;
    for (const t of qTokens) {
      if (nameTokens.has(t)) {
        metaBoost += 1.5;
        metaMatched++;
      } else if (descTokens.has(t)) {
        metaBoost += 0.5;
        metaMatched++;
      }
    }
    const metaPhrase =
      qTokens.length > 1 && [fm.name, fm.description, ...fm.aliases].some((s) => phraseOf(s).includes(qPhrase));
    if (metaPhrase) metaBoost += 1;

    // Every non-blank, non-heading body line is searchable; parsed facts give tag and date.
    const factsByLine = new Map(parsed.facts.map((f) => [f.line, f]));
    const bodyLines = parsed.body.split("\n");
    const offset = file.content.split("\n").length - bodyLines.length;
    let fileHits = 0;
    let inFence = false;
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
      const lineTokens = new Set(tokenise(text));
      let overlap = 0;
      for (const t of qTokens) if (lineTokens.has(t)) overlap++;
      if (overlap === 0) return;
      const coverage = overlap / qTokens.length;
      const phrase = qTokens.length > 1 && phraseOf(text).includes(qPhrase) ? 2 : 0;
      const score = overlap + coverage + phrase + metaBoost;
      const at = fact?.at;
      fileHits++;
      out.push({
        path: file.path,
        line: lineNo,
        text,
        tag: fact?.tag ?? null,
        ...(at ? { at } : {}),
        stale: isFactStale({ at }, fm, file.path, opts.now),
        score: Math.round(score * 100) / 100,
        version: file.version,
        sortDate: at ?? fm.updated ?? "",
      });
    });

    if (fileHits === 0 && metaMatched > 0) {
      const score = metaBoost + metaMatched / qTokens.length;
      out.push({
        path: file.path,
        line: 1,
        text: fm.description || fm.name || slugOf(file.path),
        tag: null,
        stale: isFactStale({}, fm, file.path, opts.now),
        score: Math.round(score * 100) / 100,
        version: file.version,
        sortDate: fm.updated ?? "",
      });
    }
  }

  out.sort(
    (a, b) =>
      b.score - a.score ||
      (a.sortDate < b.sortDate ? 1 : a.sortDate > b.sortDate ? -1 : 0) ||
      a.path.localeCompare(b.path) ||
      a.line - b.line,
  );
  return out.slice(0, limit).map(({ sortDate: _sortDate, ...r }) => r);
}
