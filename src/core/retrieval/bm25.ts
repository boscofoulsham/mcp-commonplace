// Lexical channel (DESIGN 7.4): BM25F over the v1 tokeniser and stemmer, with v1's alias synonym
// groups as a query expansion. The inverted index is built once per corpus array and cached.
import { projectNameOf, slugOf } from "../paths.ts";
import { phraseAndTokens, tokenise } from "../search.ts";
import type { RetrievalDoc, Retriever } from "../types.ts";
import { compareDocs } from "./corpus.ts";

export type Bm25Field = "name" | "aliases" | "description" | "heading" | "text";

export interface Bm25Options {
  k1?: number;
  b?: number;
  fieldWeights?: Partial<Record<Bm25Field, number>>;
  /**
   * Multi-term queries drop matches scoring below this share of the top match, but never from the
   * first KEEP_TOP results. 0 turns pruning off (hybrid search does, so the fusion sees every
   * lexical candidate). Default 0.3.
   */
  minRelativeScore?: number;
  /** Count a project's folder name as a name of its files, as strongly as their own (default false, as v2 did). */
  projectNames?: boolean;
}

/**
 * Field weights. A term in a file's name or aliases says the whole file is about it, so it counts
 * twice as much as one in the line itself (DESIGN 7.4). A heading is a narrower but vaguer signal
 * than the line ("History", "Pricing"), so 0.75. Descriptions are written as reading instructions
 * ("read for product, launch or strategy questions") and mention many topics, so they count least.
 */
export const BM25_FIELD_WEIGHTS: Readonly<Record<Bm25Field, number>> = Object.freeze({
  name: 2,
  aliases: 2,
  description: 0.5,
  heading: 0.75,
  text: 1,
});

export const BM25_DEFAULTS = Object.freeze({ k1: 1.2, b: 0.75, minRelativeScore: 0.3 });

/**
 * Score multiplier for a line containing the whole query as an exact phrase (multi-word queries
 * only). v1 ranked such lines above everything else; in BM25 a modest bonus is enough, because a
 * line with the phrase already matches every term.
 */
export const PHRASE_BOOST = 1.25;

/** Pruning never removes the first KEEP_TOP results, so it cannot change recall@5. */
export const KEEP_TOP = 5;

const FIELDS: readonly Bm25Field[] = ["name", "aliases", "description", "heading", "text"];
/** Fields that belong to the line itself. A body doc is only a candidate when one of these matches. */
const OWN_FIELDS = new Set<Bm25Field>(["heading", "text"]);

interface Posting {
  docs: number[];
  /** BM25F pseudo term frequency: weighted, length-normalised tf summed over fields. */
  tfs: number[];
  /** Whether the term matched the doc's own text or heading (always true for file-level docs). */
  own: boolean[];
}

interface AliasGroup {
  members: string[];
}

/** The groups' member phrases by their first word, so a text is checked against the few that could stand in it. */
type AliasLookup = Map<string, { member: string; group: number }[]>;

interface Bm25Index {
  docs: RetrievalDoc[];
  postings: Map<string, Posting>;
  /** " <phrase of text> " per doc, for exact-phrase checks. */
  phrases: string[];
  groups: AliasGroup[];
  /** Every (member, group) pair, longest member first, for greedy query expansion. */
  aliasCandidates: { member: string; group: number }[];
}

/** Index cache: corpus array, then the options that shape the index (b, weights and projectNames; k1 is query-time). */
const indexCache = new WeakMap<RetrievalDoc[], Map<string, Bm25Index>>();

/** Lowercase words separated by single spaces, as v1 compares phrases. */
export function phraseOf(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

const conceptToken = (group: number): string => `\u0000alias:${group}`;

/**
 * Synonym groups as v1 builds them: each file's name and aliases, when there are at least two
 * distinct phrases. One difference: a file without a name contributes its slug (RetrievalDoc.fileName
 * falls back to it), so people/alex-example.md with aliases [Alex] links "alex example" and "alex".
 * Only files in the corpus count, so a prefix-filtered search expands with in-scope files only.
 */
function aliasGroups(docs: RetrievalDoc[]): AliasGroup[] {
  const seen = new Set<string>();
  const groups: AliasGroup[] = [];
  for (const d of docs) {
    if (seen.has(d.path)) continue;
    seen.add(d.path);
    const members = [...new Set([d.fileName, ...d.aliases].map(phraseOf).filter((m) => m.length > 0))];
    if (members.length >= 2) groups.push({ members });
  }
  return groups;
}

function aliasLookup(groups: AliasGroup[]): AliasLookup {
  const out: AliasLookup = new Map();
  groups.forEach((g, group) => {
    for (const member of g.members) {
      const first = member.split(" ", 1)[0]!;
      const list = out.get(first);
      if (list) list.push({ member, group });
      else out.set(first, [{ member, group }]);
    }
  });
  return out;
}

/** Concept tokens for the alias groups whose members appear in a text as whole words, in group order. */
function conceptsIn({ words, phrase }: TextStats, aliases: AliasLookup): string[] {
  let found: Set<number> | undefined;
  for (const w of words) {
    for (const { member, group } of aliases.get(w) ?? []) {
      // A member of one word is the word itself.
      if (member === w || phrase.includes(` ${member} `)) (found ??= new Set()).add(group);
    }
  }
  return found ? [...found].sort((a, b) => a - b).map(conceptToken) : [];
}

/** What a text gives whatever the rest of memory holds. */
export interface TextStats {
  /** Terms and how often each occurs. */
  tf: Map<string, number>;
  length: number;
  /** " <phrase of text> " */
  phrase: string;
  /** The words of the phrase, in order. */
  words: readonly string[];
}

function textStats(text: string): TextStats {
  const tf = new Map<string, number>();
  const { phrase, words, tokens } = phraseAndTokens(text);
  for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
  return { tf, length: tokens.length, phrase: ` ${phrase} `, words };
}

/** Per line, kept as long as the line's doc is: every index that holds the line needs the same, and after a write most lines are the old ones. */
const lineStats = new WeakMap<RetrievalDoc, TextStats>();

export function statsOf(doc: RetrievalDoc): TextStats {
  let s = lineStats.get(doc);
  if (!s) lineStats.set(doc, (s = textStats(doc.text)));
  return s;
}

interface FieldStats {
  tf: Map<string, number>;
  length: number;
}

function withConcepts(s: TextStats, aliases: AliasLookup): FieldStats {
  const concepts = conceptsIn(s, aliases);
  if (concepts.length === 0) return s;
  const tf = new Map(s.tf);
  for (const c of concepts) tf.set(c, 1);
  return { tf, length: s.length };
}

/** Term frequencies and length of a field made of one or more separate phrases (aliases are a list). */
function fieldStats(parts: string[], aliases: AliasLookup): FieldStats {
  const tf = new Map<string, number>();
  let length = 0;
  for (const part of parts) {
    const s = textStats(part);
    length += s.length;
    for (const [t, n] of s.tf) tf.set(t, (tf.get(t) ?? 0) + n);
    for (const c of conceptsIn(s, aliases)) tf.set(c, 1);
  }
  return { tf, length };
}

const EMPTY: FieldStats = { tf: new Map(), length: 0 };

function buildIndex(docs: RetrievalDoc[], b: number, weights: Record<Bm25Field, number>, projectNames: boolean): Bm25Index {
  const groups = aliasGroups(docs);
  const aliases = aliasLookup(groups);
  const sections = new Map<string, FieldStats>();
  const sectionStats = (section: string): FieldStats => {
    let s = sections.get(section);
    if (!s) sections.set(section, (s = fieldStats([section], aliases)));
    return s;
  };
  // File metadata is shared by every doc of a file: tokenise it once per path.
  const meta = new Map<string, Pick<Record<Bm25Field, FieldStats>, "name" | "aliases" | "description">>();
  const perDoc: Record<Bm25Field, FieldStats>[] = docs.map((d) => {
    let m = meta.get(d.path);
    if (!m) {
      // v1 matched the slug as part of the name ("alex-example" for a file named "Alex").
      const slug = slugOf(d.path);
      const names = phraseOf(d.fileName) === phraseOf(slug) ? [d.fileName] : [d.fileName, slug];
      const project = projectNames ? projectNameOf(d.path, d.fileName) : undefined;
      if (project) names.push(project);
      m = {
        name: fieldStats(names, aliases),
        aliases: fieldStats(d.aliases, aliases),
        description: fieldStats([d.description], aliases),
      };
      meta.set(d.path, m);
    }
    if (d.fileLevel) return { ...m, heading: EMPTY, text: EMPTY };
    return { ...m, heading: d.section ? sectionStats(d.section) : EMPTY, text: withConcepts(statsOf(d), aliases) };
  });

  // Average length per field over the docs that have the field, so empty fields do not shrink it.
  const avg = {} as Record<Bm25Field, number>;
  for (const f of FIELDS) {
    let sum = 0;
    let n = 0;
    for (const s of perDoc) {
      if (s[f].length > 0) {
        sum += s[f].length;
        n++;
      }
    }
    avg[f] = n > 0 ? sum / n : 1;
  }

  const postings = new Map<string, Posting>();
  const add = (t: string, di: number, tf: number, own: boolean): void => {
    const p = postings.get(t);
    if (!p) postings.set(t, { docs: [di], tfs: [tf], own: [own] });
    else if (p.docs.at(-1) === di) {
      // The same term in a later field of the same doc: the fields' shares add up.
      p.tfs[p.tfs.length - 1]! += tf;
      p.own[p.own.length - 1] ||= own;
    } else {
      p.docs.push(di);
      p.tfs.push(tf);
      p.own.push(own);
    }
  };
  perDoc.forEach((stats, di) => {
    for (const f of FIELDS) {
      const w = weights[f];
      const s = stats[f];
      if (w === 0 || s.tf.size === 0) continue;
      // Length at least 1: a field can match only through an alias made of stop words ("The"), and
      // with b = 1 a zero length would divide by zero.
      const norm = 1 - b + (b * Math.max(s.length, 1)) / avg[f];
      const own = docs[di]!.fileLevel || OWN_FIELDS.has(f);
      for (const [t, tf] of s.tf) add(t, di, (w * tf) / norm, own);
    }
  });

  const aliasCandidates = groups
    .flatMap((g, group) => g.members.map((member) => ({ member, group })))
    .sort((x, y) => y.member.length - x.member.length || x.group - y.group || (x.member < y.member ? -1 : 1));

  return { docs, postings, phrases: docs.map((d) => statsOf(d).phrase), groups, aliasCandidates };
}

/**
 * v1's query expansion (expandAliases in src/core/search.ts) over the index's groups: alias phrases
 * found in the query as whole words, longest first, are replaced by one concept token per group.
 */
function expandQuery(index: Bm25Index, qPhrase: string): { concepts: string[]; rest: string } {
  let rest = ` ${qPhrase} `;
  const concepts: string[] = [];
  for (const { member, group } of index.aliasCandidates) {
    const needle = ` ${member} `;
    if (!rest.includes(needle)) continue;
    while (rest.includes(needle)) rest = rest.replaceAll(needle, "  ");
    const c = conceptToken(group);
    if (!concepts.includes(c)) concepts.push(c);
  }
  return { concepts, rest: rest.trim() };
}

function checkNumber(name: string, v: number, min: number, max = Infinity): number {
  if (!Number.isFinite(v) || v < min || v > max) {
    throw new RangeError(`Bm25Retriever: ${name} must be a number from ${min}${max === Infinity ? " up" : ` to ${max}`}, got ${v}.`);
  }
  return v;
}

/**
 * BM25F (Robertson and Zaragoza's simple variant): per doc and term, a pseudo term frequency
 * tf~ = sum over fields of weight * tf / (1 - b + b * fieldLength / averageFieldLength), then
 * score = sum over query terms of idf * tf~ / (k1 + tf~), idf = ln(1 + (N - df + 0.5) / (df + 0.5)).
 * Simplification: one b for every field (fields are short; tuning b per field buys little here).
 *
 * Fields: the line's text and section heading, and its file's name (plus slug), aliases and
 * description. File metadata is shared by every line of the file, so on its own it cannot make a
 * line a match: a body line is a candidate only when a query term hits its text or heading, and
 * metadata then adds to its score (v1 did the same). A file-level doc matches on metadata alone,
 * which is how a query naming a file finds it.
 */
export class Bm25Retriever implements Retriever {
  readonly name = "lexical" as const;
  private readonly k1: number;
  private readonly b: number;
  private readonly weights: Record<Bm25Field, number>;
  private readonly minRelativeScore: number;
  private readonly projectNames: boolean;
  private readonly indexKey: string;

  constructor(opts: Bm25Options = {}) {
    this.k1 = checkNumber("k1", opts.k1 ?? BM25_DEFAULTS.k1, 0);
    this.b = checkNumber("b", opts.b ?? BM25_DEFAULTS.b, 0, 1);
    this.minRelativeScore = checkNumber("minRelativeScore", opts.minRelativeScore ?? BM25_DEFAULTS.minRelativeScore, 0, 1);
    const weights = { ...BM25_FIELD_WEIGHTS };
    for (const f of FIELDS) {
      const w = opts.fieldWeights?.[f];
      if (w !== undefined) weights[f] = checkNumber(`fieldWeights.${f}`, w, 0);
    }
    this.weights = weights;
    this.projectNames = opts.projectNames ?? false;
    this.indexKey = `${this.projectNames}|${this.b}|${FIELDS.map((f) => weights[f]).join(",")}`;
  }

  async retrieve(query: string, corpus: RetrievalDoc[], k: number): Promise<{ doc: RetrievalDoc; score: number }[]> {
    return this.search(query, corpus, k);
  }

  /** Synchronous form of retrieve. */
  search(query: string, corpus: RetrievalDoc[], k: number): { doc: RetrievalDoc; score: number }[] {
    return this.searchScored(query, corpus, k).items;
  }

  /**
   * search, plus the most a line could score for this query: the sum of its terms' idf, words the memory does not
   * hold included. score / maxScore says how much of the question a line covers, on a scale that means the same for
   * every query, which is what score fusion needs.
   */
  searchScored(query: string, corpus: RetrievalDoc[], k: number): { items: { doc: RetrievalDoc; score: number }[]; maxScore: number } {
    if (k <= 0 || corpus.length === 0) return { items: [], maxScore: 0 };
    const index = this.indexFor(corpus);
    const qPhrase = phraseOf(query);
    const { concepts, rest } = expandQuery(index, qPhrase);
    const terms = [...new Set([...tokenise(rest), ...concepts])];
    if (terms.length === 0) return { items: [], maxScore: 0 };

    const n = index.docs.length;
    const scores = new Float64Array(n);
    const own = new Uint8Array(n);
    const touched: number[] = [];
    let matchedTerms = 0;
    let maxScore = 0;
    for (const t of terms) {
      const p = index.postings.get(t);
      if (!p) {
        maxScore += Math.log(1 + (n + 0.5) / 0.5);
        continue;
      }
      matchedTerms++;
      const df = p.docs.length;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      maxScore += idf;
      for (let j = 0; j < p.docs.length; j++) {
        const d = p.docs[j]!;
        const tf = p.tfs[j]!;
        if (scores[d] === 0) touched.push(d); // every contribution is positive, so 0 means unseen
        scores[d] = scores[d]! + (idf * tf) / (this.k1 + tf);
        if (p.own[j]) own[d] = 1;
      }
    }

    const phrase = qPhrase.includes(" ") ? ` ${qPhrase} ` : null;
    const results: { doc: RetrievalDoc; score: number }[] = [];
    for (const d of touched) {
      if (!own[d]) continue;
      const doc = index.docs[d]!;
      const boost = phrase && !doc.fileLevel && index.phrases[d]!.includes(phrase) ? PHRASE_BOOST : 1;
      results.push({ doc, score: scores[d]! * boost });
    }
    results.sort((x, y) => y.score - x.score || compareDocs(x.doc, y.doc));
    return { items: pruneWeak(results, matchedTerms, this.minRelativeScore).slice(0, k), maxScore };
  }

  private indexFor(corpus: RetrievalDoc[]): Bm25Index {
    let byOpts = indexCache.get(corpus);
    if (!byOpts) {
      byOpts = new Map();
      indexCache.set(corpus, byOpts);
    }
    let index = byOpts.get(this.indexKey);
    if (!index) {
      index = buildIndex(corpus, this.b, this.weights, this.projectNames);
      byOpts.set(this.indexKey, index);
    }
    return index;
  }
}

/**
 * Drops obviously weak matches for multi-term queries: below `minRelative` of the top score, and
 * only after the first KEEP_TOP results. Results must be sorted best first. Single-term queries keep
 * everything: every match contains the only term.
 */
export function pruneWeak<T extends { score: number }>(sorted: T[], matchedTerms: number, minRelative: number): T[] {
  if (matchedTerms < 2 || minRelative <= 0 || sorted.length <= KEEP_TOP) return sorted;
  const floor = sorted[0]!.score * minRelative;
  return sorted.filter((r, i) => i < KEEP_TOP || r.score >= floor);
}
