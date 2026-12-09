// Ingest matcher (DESIGN 7.11, step 3): each candidate fact from a note is compared with what memory
// holds now and classed as duplicate, update, contradiction or new, with a plain-English reason and a
// confidence. Deterministic: the only model involved is the optional embedder behind hybrid search.
// Runtime-agnostic: no Node or Workers imports.
import { lexicalSimilarity, prepare, type Prepared } from "../consolidate/similarity.ts";
import { LEXICAL_THRESHOLD } from "../consolidate/index.ts";
import { parseMemoryFile } from "../format.ts";
import { isMemoryPath } from "../paths.ts";
import { buildCorpus, isVisibleAt, searchMemory } from "../retrieval/index.ts";
import { stem, tokenise } from "../search.ts";
import { isLiveAt, isoDay } from "../temporal.ts";
import { LIMITS, type FactLine, type RetrievalDeps, type RetrievalDoc, type ScoredDoc, type Snapshot } from "../types.ts";
import type { Candidate, Match, MemoryRef } from "./types.ts";
import { isOpinion } from "./extract-rules.ts";
import { otherOwnedSubject, type OtherOwner } from "./extract-sides.ts";

// ---------------------------------------------------------------------------
// Thresholds. Chosen on hand-made cases and the round-1 and round-2 notes (see tests/ingest-*.test.ts).
// ---------------------------------------------------------------------------

/** Memory lines retrieved per candidate. The right line is nearly always in the first few; more only adds noise. */
export const MATCH_TOP_K = 8;

/**
 * Duplicate by wording: the mean of token Jaccard and trigram Dice, the same measure and threshold
 * consolidation uses for near-duplicate lines, with values that do not contradict each other.
 */
export const DUPLICATE_LEXICAL = LEXICAL_THRESHOLD;

/**
 * Duplicate by meaning: the dense channel's cosine (query against passage) when hybrid search ran.
 * Set high because embeddings barely see numbers: it only counts when the candidate adds no value
 * memory lacks. Not tuned (no model runs in this repo's CI); a missed paraphrase becomes a reviewable
 * "new" fact, a false duplicate would silently drop a fact, so the cost is lopsided.
 */
export const DUPLICATE_DENSE = 0.9;

/**
 * Share of the smaller line's subject words a line below SUBJECT_UNSURE must share, beside a
 * conflicting value of the same unit, to be flagged as a possible rival of a new fact.
 */
export const RIVAL_OVERLAP = 0.4;

/** Duplicate by value: the candidate's values all appear in the memory line and they share this much of the candidate's subject words. */
export const DUPLICATE_VALUE_OVERLAP = 0.3;

/**
 * Subject score at or above which a memory line is about the same thing as the candidate. With
 * conflicting values that makes an update (note newer) or a contradiction (note not newer).
 */
export const SUBJECT_SAME = 0.55;

/**
 * Subject score from which a conflicting memory line is worth a human's look. Between this and
 * SUBJECT_SAME the line may be the same fact or a neighbour: it is flagged as a contradiction with a
 * low confidence, never edited.
 */
export const SUBJECT_UNSURE = 0.4;

/** Subject words two lines must share before their subject score counts: one shared name is not a subject. */
export const MIN_SHARED_SUBJECT = 2;

/** Score adjustments to the subject score, each explained where it is applied. */
export const SUBJECT_BONUS = {
  /** Both lines name the same person, company or product. */
  sharedEntity: 0.15,
  /** Both count the same unit ("38 showrooms", "three more showrooms"). */
  sharedUnit: 0.1,
  /** The candidate says it changed ("now", "moved to", "rises"). */
  changeWord: 0.1,
  /** The candidate's "from X to Y" names memory's value as X: the strongest sign of an update. */
  previousValue: 0.25,
  /**
   * The same quantity (see isSameQuantity): applied only from SUBJECT_UNSURE, and exactly the
   * gap to SUBJECT_SAME, so it lowers the update bar to SUBJECT_UNSURE for such lines and no further.
   */
  sameQuantity: SUBJECT_SAME - SUBJECT_UNSURE,
} as const;

/**
 * A clause of an updated memory line, other than the one whose value changes, with at least this
 * many subject words the note does not share holds a claim the note does not cover ("the offer is
 * accepted" beside "the start date is 11 January 2027"): superseding would close it too, so it is held for a person.
 */
export const UNCOVERED_CLAUSE_WORDS = 2;

/** Best-hit fallback for a new fact's file: the hit must share at least this many subject words. */
export const TARGET_MIN_SHARED = 2;

/**
 * A name in more files than this (the company, the founder) tells nothing apart: it is not used to
 * compare lines or to choose a file.
 */
export const MAX_ENTITY_FILES = 4;

/** The file suggested to a person for a new fact that no file fits; ingest never appends to it by itself. */
export const INBOX_PATH = "topics/inbox.md";

/**
 * A name in more than 1/UBIQUITOUS_SHARE of memory's files (and in more than MAX_ENTITY_FILES) is
 * everywhere: the company and its founder. It cannot tell two lines' subjects apart, so entity
 * agreement ignores it.
 */
export const UBIQUITOUS_SHARE = 3;

// ---------------------------------------------------------------------------
// Values: numbers, money, percentages, clock times and dates, typed so only like is compared with like
// ---------------------------------------------------------------------------

type ValueKind = "count" | "money" | "percent" | "date" | "time" | "id";

interface Value {
  kind: ValueKind;
  /** As written ("38 showrooms", "£4.50", "11 January 2027"), for reasons. Only digits, symbols and words. */
  raw: string;
  start: number;
  end: number;
  n?: number;
  currency?: string;
  /** Stemmed noun after a count ("showroom"), "" when none. */
  unit?: string;
  /** "three more showrooms": a change, not a state, so it is never compared. */
  delta?: boolean;
  /** "at least 18 months", "above 6 percent": a limit, compared only with another limit. */
  bound?: boolean;
  /** Stemmed noun a price or share is of: "£2.20 per activated code" and "11 percent of codes" give "code". */
  per?: string;
  /** Stemmed content words just before the value and in its unit phrase, other than the unit: what the value measures. */
  near: string[];
  y?: number;
  m?: number;
  d?: number;
}

const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_ABBR: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const FULL = MONTH_NAMES.join("|");
const ABBR = Object.keys(MONTH_ABBR).join("|");
const NUMBER_WORDS: Record<string, number> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100,
}; // "one" is left out: "no one", "one of the" are far more common than a count of one.
const DELTA_WORDS = new Set(["more", "fewer", "extra", "additional", "new", "further", "less"]);
/** Words after a number that are not its unit. */
const NOT_UNIT = new Set([
  "and", "or", "to", "in", "on", "at", "by", "for", "from", "with", "per", "a", "an", "the", "of", "is", "are", "was", "were",
  "so", "but", "after", "before", "than", "until", "since", "now", "this", "that", "each", "every", "as", "if", "when",
]);
const MULTIPLIER: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, bn: 1e9, billion: 1e9 };

function monthNumber(word: string): number {
  const w = word.toLowerCase().replace(/\.$/, "");
  const full = MONTH_NAMES.indexOf(w);
  return full >= 0 ? full + 1 : (MONTH_ABBR[w] ?? 0);
}

function num(s: string): number {
  return Number(s.replace(/,/g, ""));
}

interface Rule {
  re: RegExp;
  make: (m: RegExpExecArray) => Omit<Value, "raw" | "start" | "end" | "near">;
}

/** "8pm" as 20:00, in minutes after midnight. */
function clockMinutes(h: number, min: number, half?: string): number {
  const hour = half ? (h % 12) + (half.toLowerCase() === "pm" ? 12 : 0) : h;
  return hour * 60 + min;
}

// Order matters: each rule masks what it matched, so "1 January 2027" is one date, not a count and a year.
const RULES: Rule[] = [
  // Email addresses and web links are values too: a new address is a change, never "already known".
  { re: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\bhttps?:\/\/[^\s<>()]+/gi, make: () => ({ kind: "id" }) },
  { re: /\b(\d{4})-(\d{2})-(\d{2})\b/g, make: (m) => ({ kind: "date", y: num(m[1]!), m: num(m[2]!), d: num(m[3]!) }) },
  // Clock times ("08:00", "8pm", "8.30am"): opening hours and deadlines change like any other value.
  { re: /\b([01]?\d|2[0-3]):([0-5]\d)\b/g, make: (m) => ({ kind: "time", n: clockMinutes(num(m[1]!), num(m[2]!)) }) },
  {
    re: /\b(1[0-2]|0?[1-9])(?:[.:]([0-5]\d))?\s?(am|pm)\b/gi,
    make: (m) => ({ kind: "time", n: clockMinutes(num(m[1]!), m[2] ? num(m[2]) : 0, m[3]!) }),
  },
  {
    re: new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${FULL}|${ABBR})\\.?(?:,?\\s+(\\d{4}))?\\b`, "gi"),
    make: (m) => ({ kind: "date", d: num(m[1]!), m: monthNumber(m[2]!), ...(m[3] ? { y: num(m[3]) } : {}) }),
  },
  {
    re: new RegExp(`\\b(${FULL}|${ABBR})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, "gi"),
    make: (m) => ({ kind: "date", m: monthNumber(m[1]!), d: num(m[2]!), ...(m[3] ? { y: num(m[3]) } : {}) }),
  },
  { re: new RegExp(`\\b(${FULL}|${ABBR})\\.?\\s+(\\d{4})\\b`, "gi"), make: (m) => ({ kind: "date", m: monthNumber(m[1]!), y: num(m[2]!) }) },
  {
    re: /([£$€])\s?(\d+(?:,\d{3})*(?:\.\d+)?)(?:\s?(k|m|bn|thousand|million|billion)\b)?/gi,
    make: (m) => ({ kind: "money", currency: m[1]!, n: num(m[2]!) * (MULTIPLIER[(m[3] ?? "").toLowerCase()] ?? 1) }),
  },
  { re: /(?<![\w.])(\d+(?:\.\d+)?)\s?(?:%|per\s?cent\b|percent\b)/gi, make: (m) => ({ kind: "percent", n: num(m[1]!) }) },
  // A bare month name; "may" is left out because it is usually a verb.
  { re: new RegExp(`\\b(${MONTH_NAMES.filter((x) => x !== "may").join("|")})\\b`, "gi"), make: (m) => ({ kind: "date", m: monthNumber(m[1]!) }) },
  { re: /(?<![\w.,:£$€-])((?:19|20)\d{2})(?![\w:]|\.\d)/g, make: (m) => ({ kind: "date", y: num(m[1]!) }) },
  { re: /(?<![\w.,:£$€-])(\d+(?:,\d{3})*(?:\.\d+)?)(?![\w:]|\.\d)/g, make: (m) => ({ kind: "count", n: num(m[1]!) }) },
  { re: new RegExp(`\\b(${Object.keys(NUMBER_WORDS).join("|")})\\b`, "gi"), make: (m) => ({ kind: "count", n: NUMBER_WORDS[m[1]!.toLowerCase()]! }) },
];

/**
 * How far around a value the patterns look, in characters. Every look-behind and look-ahead is cut to
 * this window, so reading a line stays linear in its length however many numbers it holds.
 */
const LOOK = 60;

/** A plural noun straight after a number ("12 months", "4 stores"): what the number counts. */
const PLURAL_AFTER = /^\s+[a-z][a-z-]*[^s\W]s\b/;

const UNIT_AFTER = /^\s+(?:(more|fewer|extra|additional|new|further|less)\s+)?([a-z][a-z-]*)/i;
/** The phrase a price or a share is of: "per activated code", "for each card", "of codes issued". */
const PER_AFTER = /^\s*(?:per|for each|for every|each|a|an|of)\s+((?:[a-z][a-z-]*\s+){0,2}[a-z][a-z-]*)/i;
/** Words that make a value a limit rather than a state. */
const BOUND_BEFORE = /\b(?:at least|at most|more than|less than|fewer than|no more than|no less than|no fewer than|a minimum of|a maximum of|above|below|under)\s+$/i;
/** Words that never say what a value measures. */
const NOT_NEAR = new Set([
  ...NOT_UNIT, "has", "have", "had", "be", "been", "about", "around", "roughly", "nearly", "almost", "just", "only", "still",
  "its", "their", "our", "his", "her", "it", "we", "they", "i", "you", "up", "down", "over", "under", "least", "most", "some",
]);
/** Capitalised words that can stand before a number without naming anything ("At 85 stores", "Over 600"). */
const NOT_A_NAME = new Set([...NOT_NEAR, "approximately", "all", "now"]);

/** Content words among the two words before a value, within its clause: "live in 85 stores" gives "live". */
function nearBefore(lead: string): string[] {
  const clause = lead.split(/[.;:,!?](?=\s|$)/).pop() ?? "";
  return contentStems(clause.match(/\p{L}[\p{L}'’-]*/gu)?.slice(-2) ?? []);
}

/** Stemmed content words, function words left out. */
function contentStems(words: string[]): string[] {
  return words.map((w) => w.toLowerCase()).filter((w) => !NOT_NEAR.has(w)).map((w) => stem(w));
}

/**
 * True when a number is written straight after a capitalised name ("iOS 17", "Wave 4", "Snoozly
 * 2.3"): it is part of that name, a version or a label, not a quantity that can change.
 */
function followsName(before: string): boolean {
  const word = /(?:^|[^\p{L}\p{N}])(\p{L}[\p{L}\p{N}-]*)\s+$/u.exec(before)?.[1];
  if (!word || !/\p{Lu}/u.test(word)) return false;
  const lower = word.toLowerCase();
  return !NOT_A_NAME.has(lower) && monthNumber(lower) === 0 && !WEEKDAYS.has(lower);
}

/**
 * The values in a line, in order of position. Counts carry the noun after them as their unit; prices
 * and shares carry the noun they are per or of; every value notes the words around it.
 */
function extractValues(text: string): Value[] {
  let masked = text;
  const out: Value[] = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    // Matches of one rule never overlap, so what they cover is masked once the rule is done: one
    // pass over the text per rule, not one per match.
    const cover: [number, number][] = [];
    for (let m = rule.re.exec(masked); m; m = rule.re.exec(masked)) {
      const start = m.index;
      let end = start + m[0].length;
      cover.push([start, end]);
      const lead = text.slice(Math.max(0, start - LOOK), start);
      const v: Value = { ...rule.make(m), raw: text.slice(start, end), start, end, near: nearBefore(lead) };
      // "Wave 4", "iOS 17": a label. "Runway 12 months" counts months, so the plural noun after it wins.
      if (v.kind === "count" && followsName(lead) && !PLURAL_AFTER.test(text.slice(end, end + LOOK))) continue;
      if (BOUND_BEFORE.test(lead)) v.bound = true;
      if (v.kind === "money" || v.kind === "percent") {
        const words = PER_AFTER.exec(text.slice(end, end + LOOK))?.[1]?.split(/\s+/) ?? [];
        const cut = words.findIndex((w) => NOT_NEAR.has(w.toLowerCase()));
        const phrase = cut >= 0 ? words.slice(0, cut) : words;
        const head = phrase[phrase.length - 1];
        if (head) {
          v.per = stem(head.toLowerCase());
          v.near.push(...contentStems(phrase.slice(0, -1)));
        }
      }
      if (v.kind === "count") {
        const after = UNIT_AFTER.exec(text.slice(end, end + LOOK));
        const word = after?.[2]?.toLowerCase();
        const delta = after?.[1] !== undefined && DELTA_WORDS.has(after[1].toLowerCase());
        if (word && !NOT_UNIT.has(word) && monthNumber(word) === 0) {
          v.unit = stem(word);
          end += after![0].length;
          v.raw = text.slice(start, end);
        } else {
          v.unit = "";
        }
        if (delta) v.delta = true;
        // A number word with no unit ("the two of them") says nothing measurable.
        if (/^[a-z]/i.test(m[1]!) && !v.unit) continue;
      }
      out.push(v);
    }
    if (cover.length > 0) masked = maskRanges(masked, cover);
  }
  return out.sort((a, b) => a.start - b.start);
}

/** `text` with each [start, end) range replaced by spaces, ranges in order and not overlapping. */
function maskRanges(text: string, ranges: [number, number][]): string {
  const parts: string[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    parts.push(text.slice(at, start), " ".repeat(end - start));
    at = end;
  }
  parts.push(text.slice(at));
  return parts.join("");
}

/**
 * Values the line names as the old state ("from £4 to £4.50", "instead of 3", "up from 38", "was 38,
 * now 41"). They are what memory may already say, not what the line claims now. "Was" and "were"
 * mark an old value only beside another value of the same kind: "CSAT for September was 91 percent"
 * states its one value in the past tense.
 */
function previousValues(text: string, values: Value[]): Set<Value> {
  const prev = new Set<Value>();
  const pastTense = new Set<Value>();
  values.forEach((v, i) => {
    const before = text.slice(Math.max(0, v.start - LOOK), v.start);
    if (/\b(?:instead of|previously|up from|down from)\s+$/i.test(before)) prev.add(v);
    else if (/\b(?:was|were)\s+$/i.test(before)) pastTense.add(v);
    const next = values[i + 1];
    if (next && /\bfrom\s+$/i.test(before) && /^\s+to\s+$/i.test(text.slice(v.end, next.start))) prev.add(v);
  });
  for (const v of pastTense) {
    if (values.some((w) => w !== v && w.kind === v.kind && !prev.has(w) && !pastTense.has(w))) prev.add(v);
  }
  return prev;
}

/**
 * Counts that are parts of a total the line also gives: in "25 stores in the South East and Wales,
 * 110 stores in total" the line's state is the 110, and the 25 is how many were added.
 */
function partsOfTotal(text: string, values: Value[]): Set<Value> {
  const total = values.find(
    (v) =>
      v.kind === "count" &&
      (/^\s+(?:[a-z-]+\s+)?(?:in total|altogether|overall)\b/i.test(text.slice(v.end, v.end + LOOK)) ||
        /\b(?:a total of|total of|in total)\s+$/i.test(text.slice(Math.max(0, v.start - LOOK), v.start))),
  );
  if (!total) return new Set();
  return new Set(values.filter((v) => v !== total && v.kind === "count" && v.unit === total.unit));
}

/**
 * Whether two values can be the same quantity: same kind, both limits or both states, same currency,
 * and for counts the same unit or no unit. A goal ("at least 18 months of runway") is not the state
 * ("runway is 9 months"), so a limit never conflicts with a plain value.
 */
function comparable(a: Value, b: Value): boolean {
  if (a.kind !== b.kind || Boolean(a.bound) !== Boolean(b.bound)) return false;
  if (a.kind === "id") return a.raw.includes("@") === b.raw.includes("@");
  if (a.kind === "money") return a.currency === b.currency;
  if (a.kind === "count") return !a.unit || !b.unit || a.unit === b.unit;
  return true;
}

/** Same value. Dates agree when every part both give is equal ("14 September" and "14 September 2026"). */
function agree(a: Value, b: Value): boolean {
  if (!comparable(a, b)) return false;
  if (a.kind === "date") {
    return (["y", "m", "d"] as const).every((k) => a[k] === undefined || b[k] === undefined || a[k] === b[k]);
  }
  if (a.kind === "id") return a.raw.toLowerCase().replace(/[.,;:]+$/, "") === b.raw.toLowerCase().replace(/[.,;:]+$/, "");
  return a.n === b.n;
}

/** Full dates, month and year, times, money, percentages and counts of something or of 10 and over: values that identify a fact. */
function distinctive(v: Value): boolean {
  if (v.kind === "date") return v.m !== undefined && (v.d !== undefined || v.y !== undefined);
  if (v.kind === "count") return Boolean(v.unit) || (v.n ?? 0) >= 10;
  return true;
}

const KIND_ORDER: ValueKind[] = ["id", "count", "money", "percent", "time", "date"];

interface ValueComparison {
  relation: "same" | "compatible" | "conflict";
  /** Memory's side of the clearest conflict, for the reason. */
  memoryValues: Value[];
  /** The note's side of the clearest conflict. */
  noteValues: Value[];
  /** The candidate adds no identifying value (see distinctive) that memory lacks. */
  covered: boolean;
  /** The candidate's "from X" value is one memory holds. */
  previousMatches: boolean;
}

function compareValues(cand: Analysis, mem: Analysis): ValueComparison {
  let conflictMem: Value[] = [];
  let conflictNote: Value[] = [];
  let extra = false;
  let covered = true;
  for (const kind of KIND_ORDER) {
    const c = cand.current.filter((v) => v.kind === kind);
    const m = mem.current.filter((v) => v.kind === kind);
    const candOnly = c.filter((x) => !m.some((y) => agree(x, y)));
    const memOnly = m.filter((y) => !c.some((x) => agree(x, y)));
    // "No change for December" adds a month, not a value that tells facts apart.
    if (candOnly.some(distinctive)) covered = false;
    if (candOnly.length > 0 || memOnly.length > 0) extra = true;
    const note = candOnly.filter((x) => memOnly.some((y) => comparable(x, y)));
    if (note.length > 0 && conflictNote.length === 0) {
      conflictNote = note;
      conflictMem = memOnly.filter((y) => note.some((x) => comparable(x, y)));
    }
  }
  const previousMatches = cand.previous.some((p) => mem.current.some((v) => agree(p, v)));
  return {
    relation: conflictNote.length > 0 ? "conflict" : extra ? "compatible" : "same",
    memoryValues: conflictMem,
    noteValues: conflictNote,
    covered,
    previousMatches,
  };
}

// ---------------------------------------------------------------------------
// Line analysis: words, values, entities
// ---------------------------------------------------------------------------

/** Words that carry no subject: fillers a note adds around a restated fact ("still", "now", "about"). */
const FILLER = new Set([
  "now", "still", "also", "just", "about", "after", "befor", "than", "been", "will", "would", "can", "could", "there", "here",
  "so", "but", "currently", "already", "continu", "because", "due", "while", "though", "although", "he", "she", "they", "them",
  "her", "his", "him", "all", "any", "some", "each", "every", "other", "very", "much", "only", "per",
]);
/** Words that say a value changed. */
const CHANGE = /\b(?:now|no longer|moved?|moves|changed?|rises|rose|raised|increased|decreased|dropped|fell|extended|pushed|slipped|brought forward|instead of|replaced|renamed|up to|down to)\b|\bfrom\b[^.;]*\bto\b/i;
const WEEKDAYS = new Set(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]);

interface Analysis {
  prep: Prepared;
  /** Subject words: stemmed content tokens without values, negations and fillers. */
  subject: Set<string>;
  previous: Value[];
  /** Values the line claims now (not deltas, not "from X" values). */
  current: Value[];
  units: Set<string>;
  changeWord: boolean;
  /** Stemmed words a "not", "no" or "never" applies to (up to three after it). */
  negatedWords: Set<string>;
}

/**
 * A negation and the words it applies to. "Without" is left out: "9 months without the extension"
 * states a condition, it does not deny anything about the extension.
 */
const NEGATION_SCOPE = /\b(?:not|no|never|none|nor|neither|cannot|[a-z]+n['’]t)\b((?:\s+[a-z][a-z'’-]*){1,3})/gi;

function negatedWordsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(NEGATION_SCOPE)) for (const t of tokenise(m[1]!)) if (!FILLER.has(t)) out.add(t);
  return out;
}

function analyse(text: string): Analysis {
  const prep = prepare(text);
  const subject = new Set([...prep.content].filter((t) => !FILLER.has(t)));
  const values = extractValues(text);
  const prev = previousValues(text, values);
  const parts = partsOfTotal(text, values);
  const current = values.filter((v) => !v.delta && !prev.has(v) && !parts.has(v));
  const units = new Set(values.flatMap((v) => (v.kind === "count" && v.unit ? [v.unit] : [])));
  return { prep, subject, previous: [...prev], current, units, changeWord: CHANGE.test(text), negatedWords: negatedWordsOf(text) };
}

/** Two stems are the same word when equal, or when both are long and share their first five letters ("extension", "extended"). */
function sameWord(a: string, b: string): boolean {
  return a === b || (a.length >= 5 && b.length >= 5 && a.slice(0, 5) === b.slice(0, 5));
}

function sharedWords(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const x of a) {
    if (b.has(x)) n++;
    else for (const y of b) if (sameWord(x, y)) { n++; break; }
  }
  return n;
}

const WORD = /[\p{L}][\p{L}\p{N}]*(?:['’][\p{L}]+)?/gu;
const NO_NAMES: ReadonlySet<string> = new Set();

function entityKey(word: string): string {
  return stem(word.toLowerCase().replace(/['’]s$/, ""));
}

/**
 * Names in a line: capitalised words not at the start of a sentence, and words with a capital inside
 * ("iOS", "HealthKit"). A capitalised first word counts only when memory uses it as a name elsewhere
 * (`known`), so "Loftrest opened..." names Loftrest but "Card activation..." names nothing.
 */
function entitiesOf(text: string, known: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  WORD.lastIndex = 0;
  for (let m = WORD.exec(text); m; m = WORD.exec(text)) {
    const w = m[0];
    const key = entityKey(w);
    if (MONTH_NAMES.includes(key) || WEEKDAYS.has(key) || w === "I") continue;
    const innerCap = /[A-Z]/.test(w.slice(1)) && /[a-z]/.test(w);
    if (!/^[A-Z]/.test(w) && !innerCap) continue;
    const before = text.slice(0, m.index).trimEnd();
    const sentenceStart = before === "" || /[.!?:;\-*]$/.test(before);
    if (innerCap || /^[A-Z0-9]+$/.test(w) || !sentenceStart || known.has(key)) out.add(key);
  }
  return out;
}

/**
 * Names after "in", "across", "outside" and the like ("25 stores in the South East and Wales"):
 * places say where something happens, not which party or product a fact is about.
 */
const PLACE = /\b(?:in|across|outside|throughout|around|near)\s+(?:the\s+)?(\p{Lu}[\p{L}'’-]*(?:(?:\s+|\s*,\s*|\s+and\s+|\s*&\s*)\p{Lu}[\p{L}'’-]*)*)/gu;

/**
 * People named only as the source of a statement or a decision ("Fiona confirmed that ...", "per
 * Sam", a closing "(Sam)", "set by Hana Sato", "we decided that with Ruth"): they say who reported
 * or decided it, not what it is about.
 */
const REPORTER =
  /\b(\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*)?)(?:\s+team)?\s+(?:said|says|confirmed|confirms|reported|reports|told|tells|mentioned|mentions|noted|notes|explained|flagged|shared|announced|claimed|claims|wrote|emailed)\b|\b(?:per|according to)\s+(\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*)?)|\((\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*)?)\)\s*[.;,!]*\s*$|\b(?:set|decided|agreed|approved|chosen|signed off)\b[^.;]{0,40}?\b(?:by|with)\s+(\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*)?)/gu;

function keysIn(pattern: RegExp, text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(pattern)) {
    const span = m.slice(1).find((g) => g !== undefined) ?? "";
    for (const w of span.match(WORD) ?? []) out.add(entityKey(w));
  }
  return out;
}

/** Every word of the texts as an entity key, whatever its case: what a side mentions, named or not. */
function wordKeys(...texts: string[]): Set<string> {
  const out = new Set<string>();
  for (const t of texts) for (const w of t.match(WORD) ?? []) out.add(entityKey(w));
  return out;
}

/** The names one side of a comparison gives, for entity agreement (see entitiesDisagree). */
interface NameSide {
  /** People, companies, products and projects it names: places and names found everywhere left out. */
  names: Set<string>;
  /** Names that only say who reported or decided the fact; they never count against agreement. */
  reporters: Set<string>;
  /** Every word it uses, lower-cased: a name the other side gives counts as mentioned when it is here. */
  words: Set<string>;
}

/** The candidate's side, with its text and heading for the name matchers of a memory file's subject. */
interface CandidateSide extends NameSide {
  text: string;
}

/** What a memory line's file is about (a project or a person), with the names that mention it. */
interface FileSubject {
  entities: Set<string>;
  words: Set<string>;
  matchers: RegExp[];
}

/**
 * Entity agreement: two lines are about different things when each names someone or something the
 * other does not mention at all ("Dr Maya Lindqvist's retainer" against "Marlow and Pine is
 * retained"). A name on one side only is fine when the other names nothing it lacks. A project or
 * person file's own subject counts as named by its lines, and is mentioned by any of its names.
 */
function entitiesDisagree(cand: CandidateSide, mem: NameSide, subject: FileSubject): boolean {
  const candExtra = [...cand.names].some((n) => !cand.reporters.has(n) && !mem.words.has(n) && !subject.words.has(n));
  if (!candExtra) return false;
  if ([...mem.names].some((n) => !mem.reporters.has(n) && !cand.words.has(n))) return true;
  const subjectMentioned = [...subject.entities].some((e) => cand.words.has(e)) || subject.matchers.some((re) => re.test(cand.text));
  return subject.entities.size > 0 && !subjectMentioned;
}

// ---------------------------------------------------------------------------
// The memory side: files, names and aliases
// ---------------------------------------------------------------------------

interface FileInfo {
  path: string;
  /**
   * Names and aliases usable for picking a target, with a matcher each. `strong` names are proper
   * names (a capital or digit) or several words ("Wellway pilot", "sales-partnerships"); a single
   * lower-case word ("leave", "hiring") is an ordinary word as often as a name.
   */
  names: { label: string; re: RegExp; strong: boolean }[];
  /** Capitalised alias words, used as a project or person file's entities. */
  entities: Set<string>;
  /** Every word of the file's name, slug and aliases, lower-cased: what its subject is called. */
  words: Set<string>;
}

interface MemoryIndex {
  files: Map<string, FileInfo>;
  /** Words memory uses as names (capitalised mid-sentence, or in an alias). */
  known: Set<string>;
  /** History-section lines by doc id: past facts, never updated or contradicted. */
  history: Set<string>;
  /** For each name, the files whose current lines mention it, with how many lines do. */
  entityFiles: Map<string, Map<string, number>>;
  /** Names in so many files (the company, the owner) that they say nothing about which thing a line is about. */
  ubiquitous: Set<string>;
  /** Names of the owner's side (see oursOf): a possessive of one of them is not another organisation's. */
  ours: Set<string>;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A matcher for a file name or alias, or null when it is too vague to choose a file by. Two-letter
 * words are skipped unless they hold a capital or a digit ("HR", "v2"); short capitalised aliases
 * match case-sensitively, so "IS" never matches "is".
 */
function nameMatcher(label: string): RegExp | null {
  const clean = label.trim().replace(/-/g, " ");
  if (clean.length < 3 && !/[A-Z0-9]/.test(clean)) return null;
  const body = escapeRe(clean).replace(/\s+/g, "[\\s-]+");
  const caseSensitive = clean.length <= 3 && /^[A-Z0-9]+$/.test(clean);
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, caseSensitive ? "u" : "iu");
}

function buildMemoryIndex(snapshot: Snapshot, asOf: string): MemoryIndex {
  const files = new Map<string, FileInfo>();
  const known = new Set<string>();
  const history = new Set<string>();
  const parsedFiles: { path: string; facts: FactLine[] }[] = [];
  for (const file of snapshot.files) {
    if (!isTargetPath(file.path)) continue;
    const parsed = parseMemoryFile(file.content);
    const fm = parsed.frontmatter;
    const slug = file.path.split("/").pop()!.replace(/\.md$/, "");
    // One label per spelling: the slug "store-rollout" and the alias "store rollout" are one name.
    const seen = new Set<string>();
    const labels = [fm.name, slug, ...fm.aliases].filter((l) => {
      const k = l.trim().toLowerCase().replace(/[\s-]+/g, " ");
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const names = labels.flatMap((label) => {
      const re = nameMatcher(label);
      return re ? [{ label, re, strong: /[A-Z0-9]/.test(label) || /[\s-]/.test(label.trim()) }] : [];
    });
    const entities = new Set<string>();
    for (const alias of fm.aliases) {
      for (const w of alias.match(WORD) ?? []) if (/^[A-Z]/.test(w) || /[A-Z]/.test(w.slice(1))) entities.add(entityKey(w));
    }
    for (const e of entities) known.add(e);
    for (const f of parsed.facts) {
      // Mid-sentence capitals in memory are names; collected with an empty `known` so only certain ones count.
      for (const e of entitiesOf(f.text, NO_NAMES)) known.add(e);
      if (f.section?.trim().toLowerCase() === "history") history.add(`${file.path}#${f.id}`);
    }
    files.set(file.path, { path: file.path, names, entities, words: wordKeys(fm.name, slug.replace(/-/g, " "), ...fm.aliases) });
    parsedFiles.push({ path: file.path, facts: parsed.facts.filter((f) => isLiveAt(f, asOf) && !history.has(`${file.path}#${f.id}`)) });
  }
  const entityFiles = new Map<string, Map<string, number>>();
  for (const { path, facts } of parsedFiles) {
    for (const f of facts) {
      for (const e of entitiesOf(f.text, known)) {
        const byPath = entityFiles.get(e) ?? new Map<string, number>();
        byPath.set(path, (byPath.get(path) ?? 0) + 1);
        entityFiles.set(e, byPath);
      }
    }
  }
  const spread = Math.max(MAX_ENTITY_FILES, files.size / UBIQUITOUS_SHARE);
  const ubiquitous = new Set([...entityFiles].filter(([, byPath]) => byPath.size > spread).map(([e]) => e));
  const profile = parsedFiles.find((f) => f.path === "profile.md")?.facts ?? [];
  return { files, known, history, entityFiles, ubiquitous, ours: oursOf(files, ubiquitous, profile, known) };
}

/** A name must be in this many of profile.md's current lines to count as the owner's own. */
export const OURS_PROFILE_LINES = 2;

/**
 * The owner's side by name: the names found everywhere (the company, the founder), the names and
 * aliases of profile.md and of people/ files (memory's people are the owner's colleagues and
 * contacts), and names profile.md keeps coming back to (in OURS_PROFILE_LINES or more of its lines:
 * the company, a co-founder), so a small memory where nothing is everywhere still knows its company.
 */
function oursOf(files: Map<string, FileInfo>, ubiquitous: Set<string>, profile: FactLine[], known: Set<string>): Set<string> {
  const ours = new Set(ubiquitous);
  for (const info of files.values()) {
    if (info.path === "profile.md" || info.path.startsWith("people/")) for (const w of info.words) ours.add(w);
  }
  const lines = new Map<string, number>();
  for (const f of profile) for (const e of entitiesOf(f.text, known)) lines.set(e, (lines.get(e) ?? 0) + 1);
  for (const [e, n] of lines) if (n >= OURS_PROFILE_LINES) ours.add(e);
  return ours;
}

/** Names that tell things apart: those in at most MAX_ENTITY_FILES files (the company and the founder are everywhere). */
function distinctiveEntities(entities: Set<string>, index: MemoryIndex): Set<string> {
  return new Set([...entities].filter((e) => (index.entityFiles.get(e)?.size ?? 0) <= MAX_ENTITY_FILES));
}

/**
 * The subject a file's lines are about: a person file's names, a project's names (from its profile
 * for the project's topic files too), nothing for area and topic files, which cover many things.
 */
function subjectOf(path: string, index: MemoryIndex): FileSubject {
  const project = /^projects\/([^/]+)\//.exec(path)?.[1];
  const infos = [project ? index.files.get(`projects/${project}/profile.md`) : undefined, /^(?:projects|people)\//.test(path) ? index.files.get(path) : undefined];
  const subject: FileSubject = { entities: new Set(), words: new Set(), matchers: [] };
  for (const info of infos) {
    if (!info) continue;
    for (const e of info.entities) if (!index.ubiquitous.has(e)) subject.entities.add(e);
    for (const w of info.words) subject.words.add(w);
    subject.matchers.push(...info.names.filter((n) => n.strong).map((n) => n.re));
  }
  return subject;
}

/** A path ingest may write to or match against: a valid memory file, never under evals/. */
function isTargetPath(path: string): boolean {
  return path.endsWith(".md") && !path.startsWith("evals/") && isMemoryPath(path);
}

/** Path depth: projects/x/topics/y.md (4) is more specific than projects/x/profile.md (3), areas/y.md (2) and profile.md (1). */
function depth(path: string): number {
  return path.split("/").length;
}

// ---------------------------------------------------------------------------
// Comparing a candidate with one memory line
// ---------------------------------------------------------------------------

interface Comparison {
  doc: RetrievalDoc;
  analysis: Analysis;
  lexical: number;
  dense: number | undefined;
  values: ValueComparison;
  negationDiffers: boolean;
  shared: number;
  /** 0..1: how sure we are that both lines are about the same thing. */
  subject: number;
  /** Subject-word overlap as a share of the smaller line, 0..1. */
  overlap: number;
  sharedEntity: boolean;
  /** Each line names a party, product or project the other does not mention (see entitiesDisagree). */
  otherEntity: boolean;
  /** The memory line is closed, or already set to close by a supersede: it is never a target again. */
  closed: boolean;
  /** The memory line is an opinion, preference or hedge (see isOpinion). */
  opinion: boolean;
  /**
   * The candidate is about another organisation's own subject ("their support team") and this line
   * does not name that organisation: memory's unqualified lines are about the owner's own, so the
   * two are never the same fact.
   */
  ownerDiffers: boolean;
}

interface CandidateContext {
  analysis: Analysis;
  /** Names in the candidate and its section heading or speaker. */
  entities: Set<string>;
  side: CandidateSide;
  /**
   * Set when the candidate's subject is owned by another organisation (see otherOwnedSubject), with
   * the names that organisation goes by in the candidate: a memory line must name one of them to be
   * about the same thing.
   */
  owner?: OtherOwner & { names: Set<string> };
}

/** What compare needs to know about a memory line, worked out once per line. */
interface MemoryContext {
  analysis: Analysis;
  /** Distinctive names, for scoring and choosing files. */
  entities: Set<string>;
  side: NameSide;
  subject: FileSubject;
}

/** Same unit: counts of the same noun, prices per the same thing, shares of the same thing, or two clock times. */
function sameUnit(a: Value, b: Value): boolean {
  if (!comparable(a, b)) return false;
  if (a.kind === "count") return Boolean(a.unit) && a.unit === b.unit;
  if (a.kind === "money" || a.kind === "percent") return Boolean(a.per) && a.per === b.per;
  return a.kind === "time";
}

/**
 * The same measure, for deciding whether two lines give rival values: counts of the same noun, or
 * other values of the same kind that are per or of the same thing (or of nothing named on both sides).
 */
function sameMeasure(a: Value, b: Value): boolean {
  if (!comparable(a, b)) return false;
  return a.kind === "count" ? Boolean(a.unit) && a.unit === b.unit : a.per === b.per;
}

/**
 * The lines differ in exactly one value each, of the same kind and unit, and a word that says what
 * memory's value measures ("live in 85 stores", "£2.50 for each activated code") is in the candidate
 * too: both give the same quantity, so less overlap elsewhere is needed to call it the same fact.
 */
function isSameQuantity(values: ValueComparison, candSubject: Set<string>): boolean {
  if (values.relation !== "conflict" || values.noteValues.length !== 1 || values.memoryValues.length !== 1) return false;
  const [note, mem] = [values.noteValues[0]!, values.memoryValues[0]!];
  if (!sameUnit(note, mem)) return false;
  return mem.near.some((w) => [...candSubject].some((x) => sameWord(w, x)));
}

/**
 * True when one line negates something the other line talks about. A negation elsewhere in a line
 * ("no change for December", "I don't miss the old tool") says nothing against the other line.
 */
function negationConflict(a: Analysis, b: Analysis): boolean {
  if (a.prep.negated === b.prep.negated) return false;
  const [negated, plain] = a.prep.negated ? [a, b] : [b, a];
  return [...negated.negatedWords].some((w) => [...plain.subject].some((x) => sameWord(w, x)));
}

function compare(c: CandidateContext, hit: ScoredDoc, memory: MemoryContext): Comparison {
  const a = c.analysis;
  const mem = memory.analysis;
  const shared = sharedWords(a.subject, mem.subject);
  const smaller = Math.min(a.subject.size, mem.subject.size);
  const overlap = smaller > 0 ? shared / smaller : 0;
  const jaccard = shared > 0 ? shared / (a.subject.size + mem.subject.size - shared) : 0;
  const values = compareValues(a, mem);
  const sharedEntity = [...c.entities].some((e) => memory.entities.has(e));
  // "Loftrest card activation is 14 percent" is not about the Wellway pilot's activation rate,
  // however alike the words: such a line is never the same fact.
  const otherEntity = entitiesDisagree(c.side, memory.side, memory.subject);
  let subject = 0;
  if (shared >= MIN_SHARED_SUBJECT && !otherEntity) {
    subject = (jaccard + overlap) / 2;
    if (sharedEntity) subject += SUBJECT_BONUS.sharedEntity;
    if ([...a.units].some((u) => mem.units.has(u))) subject += SUBJECT_BONUS.sharedUnit;
    if (values.relation === "conflict" && a.changeWord) subject += SUBJECT_BONUS.changeWord;
    if (values.previousMatches) subject += SUBJECT_BONUS.previousValue;
    if (subject >= SUBJECT_UNSURE && isSameQuantity(values, a.subject)) subject += SUBJECT_BONUS.sameQuantity;
    subject = Math.max(0, Math.min(1, subject));
  }
  return {
    doc: hit.doc,
    analysis: mem,
    lexical: lexicalSimilarity(a.prep, mem.prep),
    dense: hit.channels.dense?.score,
    values,
    negationDiffers: negationConflict(a, mem),
    shared,
    subject,
    overlap,
    sharedEntity,
    otherEntity,
    closed: Boolean(hit.doc.until || hit.doc.supersededBy),
    opinion: isOpinion(hit.doc.text),
    ownerDiffers: c.owner !== undefined && !namesOwner(c.owner.names, memory),
  };
}

/** The memory line, or its project or person file, names one of the owner's names. */
function namesOwner(names: Set<string>, memory: MemoryContext): boolean {
  return [...names].some((n) => memory.side.words.has(n) || memory.subject.entities.has(n) || memory.subject.words.has(n));
}

/** Duplicate confidence, or 0 when the line does not say the same thing. */
function duplicateScore(x: Comparison, cand: Analysis): number {
  // A value memory lacks (a new address, another date) is news, however alike the words.
  if (x.negationDiffers || x.values.relation === "conflict" || !x.values.covered || x.otherEntity) return 0;
  let score = 0;
  // 1. Near-identical wording.
  if (x.lexical >= DUPLICATE_LEXICAL) score = x.lexical;
  // 2. Same identifying values and some of the same words: "App v2: Launch is still 9 February 2027"
  //    and "App v2 launches on 9 February 2027, after ...". One shared word is not enough: a date
  //    alone ("31 January 2027") ties a pilot extension to a funding round's target close.
  const valueDup =
    x.values.covered && cand.current.some(distinctive) && x.shared >= MIN_SHARED_SUBJECT && x.overlap >= DUPLICATE_VALUE_OVERLAP;
  if (valueDup) score = Math.max(score, Math.min(0.95, 0.6 + 0.35 * x.overlap));
  // 3. Same meaning by embedding, adding no value memory lacks.
  if (x.dense !== undefined && x.dense >= DUPLICATE_DENSE && x.values.covered) score = Math.max(score, x.dense);
  return score;
}

// ---------------------------------------------------------------------------
// Reasons
// ---------------------------------------------------------------------------

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-10-19" as "19 Oct 2026"; anything else unchanged. */
export function shortDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const month = m ? SHORT_MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : iso;
}

function listValues(values: Value[]): string {
  return values.map((v) => v.raw.trim()).join(" and ");
}

function memoryDate(doc: RetrievalDoc): string | undefined {
  return doc.from ?? doc.at;
}

function written(doc: RetrievalDoc): string {
  const d = memoryDate(doc);
  return d ? `written ${shortDate(d)}` : "undated";
}

/** "Memory says 85 stores (written 19 Oct 2026); the note from 20 Nov 2026 says 110." */
function differenceText(c: Candidate, x: Comparison): string {
  const at = `${x.doc.path}:${x.doc.line}`;
  if (x.values.relation === "conflict") {
    return `Memory says ${listValues(x.values.memoryValues)} (${at}, ${written(x.doc)}); the note from ${shortDate(c.asOf)} says ${listValues(x.values.noteValues)}.`;
  }
  const which = x.analysis.prep.negated ? "memory says it is not so and the note says it is" : "memory says it is so and the note says it is not";
  return `The note and memory disagree: ${which} (${at}, ${written(x.doc)}; note from ${shortDate(c.asOf)}).`;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

function memoryRef(doc: RetrievalDoc): MemoryRef {
  return {
    path: doc.path,
    line: doc.line,
    lineId: doc.lineId,
    text: doc.text,
    ...(doc.at ? { at: doc.at } : {}),
    ...(doc.key ? { key: doc.key } : {}),
  };
}

function round(x: number): number {
  return Math.round(x * 100) / 100;
}

/**
 * Clauses of a memory line, with where each starts: split at ";" and at "and" when a new subject
 * follows ("... activated and the Loftrest contact is ..."), but not inside a name ("Marlow and Pine").
 */
const CLAUSE_BREAK =
  /;\s+|,?\s+and\s+(?=(?:the|a|an|his|her|its|their|our|my|this|that|these|those|it|he|she|they|we)\b)|(?<!\p{Lu}[\p{L}'’-]*),?\s+and\s+(?=\p{Lu})/gu;

function clauses(text: string): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = [];
  let at = 0;
  for (const m of text.matchAll(CLAUSE_BREAK)) {
    out.push({ start: at, end: m.index, text: text.slice(at, m.index) });
    at = m.index + m[0].length;
  }
  out.push({ start: at, end: text.length, text: text.slice(at) });
  return out;
}

/**
 * What the memory line says that the note does not cover, as words for the reviewer, or undefined
 * when superseding it loses nothing: an identifying value the note neither repeats nor replaces
 * ("signed on 9 January 2026"), or another clause with a name the note does not mention or
 * UNCOVERED_CLAUSE_WORDS subject words it does not share ("the Loftrest contact is Imogen Walsh").
 */
function uncovered(ctx: CandidateContext, x: Comparison): string | undefined {
  const cand = ctx.analysis;
  const mem = x.analysis;
  const replaced = new Set(x.values.memoryValues);
  const known = [...cand.current, ...cand.previous];
  const lost = mem.current.find((v) => distinctive(v) && !replaced.has(v) && !known.some((k) => agree(k, v)));
  if (lost) return `"${lost.raw.trim()}"`;
  const parts = clauses(x.doc.text);
  if (parts.length < 2) return undefined;
  // The clause that changes: the one holding the replaced value, else the one closest to the note.
  const inPart = (p: { start: number; end: number }, v: Value): boolean => v.start >= p.start && v.end <= p.end;
  const overlapOf = (p: { text: string }): number => sharedWords(cand.subject, analyse(p.text).subject);
  const main =
    parts.find((p) => [...replaced].some((v) => inPart(p, v))) ?? [...parts].sort((a, b) => overlapOf(b) - overlapOf(a))[0];
  for (const p of parts) {
    if (p === main) continue;
    const names = [...entitiesOf(p.text, NO_NAMES)].filter((n) => !ctx.side.words.has(n));
    const words = [...analyse(p.text).subject].filter((w) => ![...cand.subject].some((y) => sameWord(w, y)));
    if (names.length > 0 || words.length >= UNCOVERED_CLAUSE_WORDS) return `"${p.text.trim().replace(/[.;,]+$/, "")}"`;
  }
  return undefined;
}

/**
 * The newest current memory line, anywhere in memory, that gives the same measure as the line an
 * update would close and is about the same subject, when it is dated after the note: then the note
 * is not newer than what memory knows, whatever the matched line's date. `newer` lists every current
 * line dated after the note, compared with the candidate. Same subject: the line shares a subject
 * word with the matched line or the candidate, and MIN_SHARED_SUBJECT counting the names of their
 * project or person files ("Wellway pilot"), and names nothing the candidate does not mention. Same
 * measure: a value of the same measure as the one the update replaces, which the line says changed
 * ("extended to 28 February 2027") or measures with the same words ("runs until").
 */
function newestOnSubject(c: Candidate, ctx: CandidateContext, target: Comparison, newer: () => Comparison[], index: MemoryIndex): Comparison | undefined {
  const replaced = target.values.memoryValues;
  const measuredBy = [...replaced, ...target.values.noteValues].flatMap((v) => v.near);
  const targetWords = new Set([...target.analysis.subject, ...ctx.analysis.subject]);
  const fileWords = (path: string): Set<string> => subjectOf(path, index).words;
  const opinion = isOpinion(c.text);
  const same = newer().filter((x) => {
    if (x.doc.id === target.doc.id || x.otherEntity || (x.opinion && !opinion)) return false;
    const measure = x.analysis.current.some(
      (v) => distinctive(v) && replaced.some((r) => sameMeasure(v, r)) && (x.analysis.changeWord || v.near.some((w) => measuredBy.some((m) => sameWord(w, m)))),
    );
    if (!measure || sharedWords(x.analysis.subject, targetWords) < 1) return false;
    const wide = new Set([...x.analysis.subject, ...fileWords(x.doc.path)]);
    return sharedWords(wide, new Set([...targetWords, ...fileWords(target.doc.path)])) >= MIN_SHARED_SUBJECT;
  });
  return same.sort((a, b) => (memoryDate(b.doc) ?? "").localeCompare(memoryDate(a.doc) ?? ""))[0];
}

/** The match against a newer line found by newestOnSubject: a duplicate when it already holds the note's value, else a contradiction. */
function againstNewer(c: Candidate, target: Comparison, newest: Comparison): Match {
  const at = `${newest.doc.path}:${newest.doc.line}`;
  const base = { candidate: c, memory: memoryRef(newest.doc), confidence: round(target.subject) };
  const lead = `Memory has a newer line on this than the note from ${shortDate(c.asOf)}: ${at} (${written(newest.doc)}) says "${newest.doc.text.replace(/[.;]+$/, "")}".`;
  const holds = target.values.noteValues.every((n) => newest.analysis.current.some((v) => agree(n, v)));
  if (holds) return { ...base, class: "duplicate", reason: `${lead} It already gives the note's ${listValues(target.values.noteValues)}.` };
  return {
    ...base,
    class: "contradiction",
    reason: `${lead} The note says ${listValues(target.values.noteValues)}, and it is not newer than what memory knows, so it cannot replace ${target.doc.path}:${target.doc.line}; a person should decide.`,
  };
}

function classify(c: Candidate, ctx: CandidateContext, comparisons: Comparison[], index: MemoryIndex, newer: () => Comparison[]): Match {
  // A duplicate anywhere wins: memory already holds the fact, whatever older lines say.
  let best: { x: Comparison; score: number } | undefined;
  for (const x of comparisons) {
    const score = duplicateScore(x, ctx.analysis);
    if (score > 0 && (!best || score > best.score)) best = { x, score };
  }
  if (best) {
    return {
      candidate: c,
      class: "duplicate",
      memory: memoryRef(best.x.doc),
      reason: `Memory already says this (${best.x.doc.path}:${best.x.doc.line}, ${written(best.x.doc)}).`,
      confidence: round(best.score),
    };
  }

  // Lines about the same subject that disagree: an update, or something for a human. History lines
  // and closed lines are never replaced; a stated fact is not a new version of an opinion.
  const opinion = isOpinion(c.text);
  const disagree = comparisons.filter(
    (x) =>
      (x.values.relation === "conflict" || x.negationDiffers) &&
      x.subject >= SUBJECT_UNSURE &&
      !index.history.has(x.doc.id) &&
      !x.closed &&
      (opinion || !x.opinion),
  );
  const sure = disagree.filter((x) => x.subject >= SUBJECT_SAME);
  // Several lines on the same subject: the newest is memory's current belief, so that is the one to replace.
  const target = sure.length > 0
    ? sure.sort((a, b) => (memoryDate(b.doc) ?? "").localeCompare(memoryDate(a.doc) ?? "") || b.subject - a.subject)[0]
    : disagree.sort((a, b) => b.subject - a.subject)[0];
  if (target) {
    const diff = differenceText(c, target);
    const confidence = round(target.subject);
    const base = { candidate: c, memory: memoryRef(target.doc), confidence };
    const memDate = memoryDate(target.doc);
    if (target.subject < SUBJECT_SAME) {
      return { ...base, class: "contradiction", reason: `${diff} This may be the same fact, but the match is uncertain, so a person should decide.` };
    }
    if (!memDate) {
      return { ...base, class: "contradiction", reason: `${diff} The memory line has no date, so it is unclear which is newer.` };
    }
    if (c.asOf <= memDate) {
      const when = c.asOf === memDate ? "is from the same day" : "is older";
      return { ...base, class: "contradiction", reason: `${diff} The note ${when}, so a person should decide which is right.` };
    }
    // The matched line is older than the note, but memory may hold a newer line on the same subject
    // elsewhere (another file, or one retrieval did not rank): then the note is not the latest word.
    const newest = target.values.relation === "conflict" ? newestOnSubject(c, ctx, target, newer, index) : undefined;
    if (newest) return againstNewer(c, target, newest);
    if (!target.doc.tag) {
      return { ...base, class: "contradiction", reason: `${diff} The memory line has no provenance tag, so it cannot be superseded automatically.` };
    }
    // A note that only says "not" against a line, with no value of its own ("the receipts are not all in
    // Dext yet" against "receipts go through Dext"), gives nothing to replace the line with.
    if (target.values.relation !== "conflict") {
      return { ...base, class: "contradiction", reason: `${diff} The note only negates the memory line and gives no new value, so a person should decide.` };
    }
    // Something passed on second hand ("her contact told her") is worth a look, never a replacement.
    if (c.secondHand) {
      return { ...base, class: "contradiction", reason: `${diff} The note passes this on second hand, so it cannot replace what memory says; a person should check it.` };
    }
    // An opinion or preference (a goal, a "wants") on either side is not a value that simply changed.
    if (opinion || target.opinion) {
      return { ...base, class: "contradiction", reason: `${diff} It is an opinion, preference or goal rather than a plain value, so a person should decide.` };
    }
    const starts = c.effectiveFrom ? ` It takes effect on ${shortDate(c.effectiveFrom)}, so the old line would end that day.` : "";
    const update: Match = { ...base, class: "update", reason: `${diff} The note is newer, so the old line would be kept as history and closed.${starts}` };
    // A newer line about the same thing gives the same quantity: the matched line is not memory's
    // current value, so which one the note replaces is unclear.
    const twin = disagree.find(
      (x) =>
        x !== target &&
        (memoryDate(x.doc) ?? "") > memDate &&
        sharedWords(x.analysis.subject, target.analysis.subject) >= MIN_SHARED_SUBJECT &&
        x.values.memoryValues.some((m) => target.values.memoryValues.some((t) => sameMeasure(m, t))),
    );
    if (twin) {
      return { ...update, hold: `Memory has a newer line on this, ${twin.doc.path}:${twin.doc.line} ("${twin.doc.text}"), so a person should decide which line the note replaces.` };
    }
    const extra = uncovered(ctx, target);
    return extra
      ? { ...update, hold: `The old line also says ${extra}, which this note does not cover; superseding would close that too. Supersede it by hand and keep what is still true.` }
      : update;
  }

  // Below the subject bar, a line about the same named things that gives another value of the same
  // quantity ("Runway 12 months" against "Runway is now 10 months") may still be the same fact:
  // appending would leave two live values, so a person decides.
  const rival = comparisons.find(
    (x) =>
      x.values.relation === "conflict" &&
      x.shared >= MIN_SHARED_SUBJECT &&
      x.overlap >= RIVAL_OVERLAP &&
      !x.otherEntity &&
      !x.closed &&
      (opinion || !x.opinion) &&
      !index.history.has(x.doc.id) &&
      // Quantities only: two dates in similar lines are as often two events as one changed date.
      x.values.noteValues.some((n) => n.kind !== "date" && x.values.memoryValues.some((m) => sameMeasure(n, m))),
  );
  if (rival) {
    return {
      candidate: c,
      class: "contradiction",
      memory: memoryRef(rival.doc),
      confidence: round(rival.subject),
      reason: `${differenceText(c, rival)} The lines may not be about the same thing, but adding the note's value would leave both standing, so a person should decide.`,
    };
  }

  // A fact about another organisation's own subject belongs with that organisation, which the note
  // may name only in the heading ("Quillby": "their team is 30 people").
  const fit = chooseTarget(c, comparisons, index, new Set([...entitiesOf(c.text, index.known), ...(ctx.owner?.names ?? [])]));
  const closest = comparisons.reduce((m, x) => Math.max(m, x.lexical, x.subject), 0);
  return { candidate: c, class: "new", targetPath: fit.path, targetBy: fit.by, reason: `Nothing in memory says this. ${fit.why}`, confidence: round(1 - closest) };
}

/**
 * The file a new fact belongs in:
 * 1. Files whose proper name or alias the candidate mentions (a capitalised, numbered or several-word
 *    name), the most specific first (projects/<x>/topics/y.md over projects/<x>/profile.md over
 *    areas/ and people/ over profile.md), then the one with the most and longest names matched.
 * 2. Else the file whose current lines most often name the people, companies or products the
 *    candidate names (names found in more than MAX_ENTITY_FILES files are ignored), the most specific on a tie.
 * 3. Else the file of the closest memory line that shares at least TARGET_MIN_SHARED subject words,
 *    or names the same person or company and shares a word: lines naming an entity the candidate
 *    names first, then more shared words, then retrieval order.
 * 4. Else a file named by a one-word lower-case alias ("leave", "hiring"), by the same order as 1:
 *    such words appear in ordinary sentences, so they count only when nothing better fits.
 * 5. Else topics/inbox.md, for a person to file.
 */
type TargetBy = NonNullable<Match["targetBy"]>;

function chooseTarget(c: Candidate, comparisons: Comparison[], index: MemoryIndex, names: Set<string>): { path: string; why: string; by: TargetBy } {
  const byName = (strong: boolean): { path: string; why: string; by: TargetBy } | undefined => {
    const named: { path: string; labels: string[] }[] = [];
    for (const info of index.files.values()) {
      const labels = info.names.filter((n) => n.strong === strong && n.re.test(c.text)).map((n) => n.label);
      if (labels.length > 0) named.push({ path: info.path, labels });
    }
    const longest = (l: string[]): number => Math.max(...l.map((x) => x.length));
    // A proper name ("Wellway") says more about a subject than a common phrase ("the extension").
    const proper = (l: string[]): number => l.filter((x) => /\p{Lu}/u.test(x)).length;
    const top = named.sort(
      (a, b) =>
        depth(b.path) - depth(a.path) ||
        proper(b.labels) - proper(a.labels) ||
        b.labels.length - a.labels.length ||
        longest(b.labels) - longest(a.labels) ||
        a.path.localeCompare(b.path),
    )[0];
    return top && { path: top.path, by: strong ? "name" : "word", why: `Proposed for ${top.path} because it mentions ${top.labels.map((l) => `"${l}"`).join(" and ")}.` };
  };
  const strong = byName(true);
  if (strong) return strong;
  const votes = new Map<string, number>();
  for (const e of distinctiveEntities(names, index)) {
    const byPath = index.entityFiles.get(e);
    if (!byPath) continue;
    for (const [path, n] of byPath) votes.set(path, (votes.get(path) ?? 0) + n);
  }
  const voted = [...votes].sort((a, b) => b[1] - a[1] || depth(b[0]) - depth(a[0]) || a[0].localeCompare(b[0]))[0];
  if (voted) return { path: voted[0], by: "entity", why: `Proposed for ${voted[0]}, where memory already talks about the people or things it names.` };
  const near = comparisons
    .map((x, rank) => ({ x, rank }))
    .filter(({ x }) => x.shared >= TARGET_MIN_SHARED || (x.sharedEntity && x.shared >= 1))
    .sort((a, b) => Number(b.x.sharedEntity) - Number(a.x.sharedEntity) || b.x.shared - a.x.shared || a.rank - b.rank)[0];
  if (near) return { path: near.x.doc.path, by: "nearby", why: `Proposed for ${near.x.doc.path}, where the closest memory lines are.` };
  return byName(false) ?? { path: INBOX_PATH, by: "none", why: `No file fits it; ${INBOX_PATH} is suggested.` };
}

/**
 * The clauses of a candidate that hold a value, when it has more than one clause: "we're at 9 people
 * in support now" out of "Good news first, we're at 9 people in support now, the new agent started
 * this morning". Each is searched as well as the whole text, so chatter around a value cannot push
 * the memory line about that value out of the results.
 */
function valueClauses(text: string): string[] {
  const clauses = text.split(/[,;:]\s+|\.\s+/).map((x) => x.trim()).filter((x) => x.split(/\s+/).length >= 3);
  if (clauses.length < 2) return [];
  return clauses.filter((x) => extractValues(x).length > 0);
}

export interface MatchOptions {
  now: Date;
  deps?: RetrievalDeps;
  /** Memory lines compared per candidate (default MATCH_TOP_K). */
  topK?: number;
}

/**
 * Classes every candidate against the memory lines current on `now`. Retrieval is hybrid when deps
 * has an embedder and a vector index, else lexical (BM25). Results are in candidate order.
 */
export async function matchCandidates(candidates: Candidate[], snapshot: Snapshot, opts: MatchOptions): Promise<Match[]> {
  const asOf = isoDay(opts.now);
  const index = buildMemoryIndex(snapshot, asOf);
  // Lines that can be matched at all: current, open and not history, as retrieval would return them.
  const current = buildCorpus(snapshot, opts.now).filter(
    (d) => !d.fileLevel && isTargetPath(d.path) && isVisibleAt(d, asOf) && !d.until && !d.supersededBy && !index.history.has(d.id),
  );
  const analyses = new Map<string, MemoryContext>();
  const memoryContext = (doc: RetrievalDoc): MemoryContext => {
    let a = analyses.get(doc.id);
    if (!a) {
      const named = entitiesOf(doc.text, index.known);
      const subject = subjectOf(doc.path, index);
      // A line that names nothing inherits a project or person file's names: "The activation rate is
      // 9.8 percent" in the Wellway pilot file is about Wellway. Area and topic files are too broad.
      const entities = named.size === 0 && subject.entities.size > 0 ? subject.entities : named;
      const places = keysIn(PLACE, doc.text);
      const names = new Set([...named].filter((n) => !index.ubiquitous.has(n) && !places.has(n)));
      a = {
        analysis: analyse(doc.text),
        entities: distinctiveEntities(entities, index),
        side: { names, reporters: keysIn(REPORTER, doc.text), words: wordKeys(doc.text) },
        subject,
      };
      analyses.set(doc.id, a);
    }
    return a;
  };

  const out: Match[] = [];
  for (const c of candidates) {
    // A candidate too long to be one memory line can never be written; reading it costs time for nothing.
    if (c.text.length > LIMITS.maxLineChars) {
      out.push({ candidate: c, class: "new", reason: "Too long to compare with memory.", confidence: 0, hold: `It is longer than ${LIMITS.maxLineChars} characters, so it cannot be one memory line.` });
      continue;
    }
    const analysis = analyse(c.text);
    const entities = distinctiveEntities(new Set([...entitiesOf(c.text, index.known), ...entitiesOf(c.origin.label, index.known)]), index);
    // The heading names what a bullet is about; a transcript speaker is only who said it.
    const context = c.origin.part === "transcript" ? "" : c.origin.label;
    const places = keysIn(PLACE, c.text);
    const named = [...entitiesOf(c.text, index.known), ...entitiesOf(context, index.known)].filter((n) => !index.ubiquitous.has(n) && !places.has(n));
    const side: CandidateSide = { names: new Set(named), reporters: keysIn(REPORTER, c.text), words: wordKeys(c.text, context), text: `${context}\n${c.text}` };
    const owner = otherOwnedSubject(c.text, c.provenance, (name) => name.split(/\s+/).some((w) => index.ours.has(entityKey(w))));
    const ownerNames = owner && (owner.owner === "their" ? side.names : new Set(owner.owner.split(/\s+/).map(entityKey)));
    const ctx: CandidateContext = {
      analysis,
      entities,
      side,
      ...(owner && ownerNames ? { owner: { ...owner, names: new Set([...ownerNames].filter((n) => !index.ours.has(n))) } } : {}),
    };
    const results: ScoredDoc[] = [];
    const seen = new Set<string>();
    for (const query of [c.text, ...valueClauses(c.text)]) {
      const found = await searchMemory(snapshot, { text: query, asOf, limit: opts.topK ?? MATCH_TOP_K, now: opts.now }, opts.deps);
      for (const r of found.results) {
        if (seen.has(r.doc.id)) continue;
        seen.add(r.doc.id);
        results.push(r);
      }
    }
    const comparisons = results
      .filter((r) => !r.doc.fileLevel && isTargetPath(r.doc.path))
      .map((r) => compare(ctx, r, memoryContext(r.doc)))
      .filter((x) => !x.ownerDiffers);
    // Every current line dated after the note, compared on demand: memory may know more than the
    // lines retrieval found (see newestOnSubject).
    const newer = (): Comparison[] =>
      current.filter((d) => (memoryDate(d) ?? "") > c.asOf).map((d) => compare(ctx, { doc: d, score: 0, channels: {} }, memoryContext(d))).filter((x) => !x.ownerDiffers);
    out.push(explained(classify(c, ctx, comparisons, index, newer), ctx));
  }
  return out;
}

/**
 * The match with the extractor's decisions that shaped it said in its reason, so a reviewer sees
 * them: a fact passed on second hand, and a fact about another organisation's own subject.
 */
function explained(m: Match, ctx: CandidateContext): Match {
  const notes: string[] = [];
  if (ctx.owner) {
    const whose = ctx.owner.owner === "their" ? "the other party's own" : `${ctx.owner.owner}'s own`;
    notes.push(`The note gives this as ${whose} ("${ctx.owner.phrase}"), so memory's lines about our own organisation are not the same fact.`);
  }
  if (m.candidate.secondHand && !/second hand/.test(m.reason)) notes.push("The note passes this on second hand, so it can never replace a memory line.");
  return notes.length === 0 ? m : { ...m, reason: `${m.reason} ${notes.join(" ")}` };
}
