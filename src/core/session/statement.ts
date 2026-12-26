// Reads one fact as a sequence of words and typed values (dates, money, counts), so two facts can be
// compared part by part instead of by an overall similarity score. Pure functions: no model, no I/O.
//
// A single score cannot tell "costs 4 pounds" to "costs 5 pounds" (an update) from "Sam reports to Priya"
// to "Priya reports to Sam" (a different fact). Here every difference between two lines is named, and
// compare.ts only acts when it can account for all of them.
import { stem } from "../search.ts";

export type ValueType = "date" | "weekday" | "time" | "money" | "percent" | "version" | "number";

export interface Value {
  type: ValueType;
  /** Named parts, e.g. { d: "3", m: "3", y: "2027" }. A part one side leaves out is unknown, not different. */
  parts: Record<string, string>;
}

export interface Item {
  /** Comparison token: a stem, "@<entity>" for a known name, or "#<type>" for a value. */
  t: string;
  /** Character range in the text. */
  start: number;
  end: number;
  value?: Value;
  /** Written with a capital, or a known name. */
  name: boolean;
  /** Matched only by a first name, or "user" that may be a product's users: it may be someone else. */
  loose?: boolean;
  /** For a known name: the file it belongs to. */
  file?: string;
  /** For a known name that is not a person: which of the file's names was used. "Sleep Coach price" and "Premium price" can both be names of one pricing file. */
  as?: string;
}

export interface Statement {
  text: string;
  /** Words that carry meaning and values, in order; stop words and fillers are left out. */
  items: Item[];
  negated: boolean;
  /** Talks about how things were ("was", "used to"). */
  past: boolean;
  /** Words that make the claim less than settled ("might", "if", "planned"). */
  hedges: ReadonlySet<string>;
  /** Direction words, which stop-word removal would hide ("moved to Leeds" and "moved from Leeds"). */
  directions: ReadonlySet<string>;
  /** Says that something changed ("now", "moved", "no longer"). */
  change: boolean;
  /** Where the first present-tense verb of state starts ("is", "costs", "launches"), or -1. */
  verbAt: number;
  /** Values the line itself gives as the old ones ("from 3 March to 14 April", "up from 4 pounds"). */
  cited: ReadonlySet<Item>;
}

/** A known name: a memory file's name and aliases. */
export interface Entity {
  id: string;
  /** Items get this token; the same as `id` when omitted. */
  token?: string;
  as?: string;
  /** Lowercase words of the phrase. */
  words: string[];
  loose?: boolean;
}
export type EntityIndex = Map<string, Entity[]>;

const STOP = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "do", "does", "did", "for", "from", "has", "have", "had",
  "in", "into", "is", "it", "its", "of", "on", "or", "our", "the", "their", "them", "they", "this", "that", "these", "those", "to",
  "was", "were", "we", "which", "who", "with", "you", "your", "his", "her", "he", "she", "will", "per", "each", "am", "than", "then", "there",
]);
const FILLER = new Set([
  "currently", "now", "also", "really", "very", "just", "still", "actually", "already", "about", "around", "roughly", "approximately",
  "circa", "please", "today", "presently", "both", "indeed", "basically", "essentially", "so", "too",
]);
const NEGATION = /\b(?:not|no|never|none|nor|neither|without|cannot|nobody|nothing|[a-z]+n['\u2019]t|stopped|cancell?ed|quit)\b/i;
const PAST = /\b(?:was|were|had|used to|previously|formerly|former|ex-\w+|once|originally|until recently)\b/i;
const HEDGE =
  /\b(?:might|may|could|perhaps|maybe|possibly|probably|considering|thinking|proposed|proposes|proposal|suggested|suggests|planning|plans?|planned|hopes?|hoping|wants?|tentative|tentatively|likely|if|unless|should|would|will|going to|expected|expects|draft|provisional|provisionally|rumou?red|unconfirmed|unsure|discussed|discussing|estimate[ds]?|asked|says|said|claims?|believes?|thinks)\b/gi;
const CHANGE =
  /\b(?:now|no longer|any ?more|moved|moves|changed|changes|switched|switches|instead|renamed|replaced|replaces|replacing|rescheduled|postponed|delayed|brought forward|pushed back|pushed|updated|increased|decreased|raised|rose|fell|reduced|went up|went down|up from|down from|left|stopped|cancell?ed|dropped|became|becomes|rather than|used to|revised|corrected|correction|slipped|promoted|took over|takes over|migrated)\b/i;
const DIRECTION = /\b(?:from|to|by|for|with|before|after|above|below|over|under|until|since|into)\b/gi;
/** Not after "'s", "the" or "a", where "launch" or "end" is a noun. Present-tense verbs that give the state of something. "launched", "raised" and "met" tell of an event, and events pile up rather than replace each other. */
const STATE_VERB =
  /(?<!(?:['\u2019]s|s['\u2019]|\bthe|\ban?|\bof|\bon|\bfor)\s)\b(?:is|are|costs?|launch(?:es)?|opens?|closes?|starts?|ends?|begins?|finish(?:es)?|charges?|lasts?|takes?|contains?|has|have|runs?|weighs?|needs?|targets?|aims?|ships?|pays?|earns?|totals?|employs?|supports?|goes|holds?|uses?|requires?|allows?|sells?|expires?|renews?|works?|prefers?|wants?)\b/gi;

const MONTHS = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const MONTH_KEYS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const N = "\\d[\\d,]*(?:\\.\\d+)?";
const SCALE = "(?:\\s?(?:k|m|bn|thousand|million|billion))?";
const EDGE = "(?<![\\p{L}\\p{N}.])";
const STOPS = "(?![\\p{L}\\p{N}])";
const WORD_NUMBERS: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12",
  fifteen: "15", twenty: "20", thirty: "30", forty: "40", fifty: "50", hundred: "100",
};

const re = (src: string, flags = "giu"): RegExp => new RegExp(src, flags);
const month = (s: string): string => String(MONTH_KEYS.indexOf(s.slice(0, 3).toLowerCase()) + 1);
const some = (o: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(o).filter((e): e is [string, string] => e[1] !== undefined && e[1] !== ""));

function amount(raw: string): string {
  const m = /^([\d,]*\.?\d+)\s?(k|m|bn|thousand|million|billion)?/i.exec(raw.trim());
  if (!m) return raw;
  const scale: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, bn: 1e9, billion: 1e9 };
  return String(Number((m[1] ?? "").replace(/,/g, "")) * (scale[(m[2] ?? "").toLowerCase()] ?? 1));
}

function currency(raw: string): string {
  if (/£|pound|quid|gbp/i.test(raw)) return "gbp";
  if (/\$|dollar|usd/i.test(raw)) return "usd";
  if (/€|euro|eur/i.test(raw)) return "eur";
  return "pence";
}

/** In order: the first pattern to claim a stretch of text wins. */
const VALUE_PATTERNS: Array<{ type: ValueType; re: RegExp; parts: (m: RegExpExecArray) => Record<string, string> }> = [
  { type: "date", re: re(`${EDGE}(\\d{4})-(\\d{2})-(\\d{2})${STOPS}`), parts: (m) => ({ y: m[1]!, m: String(Number(m[2])), d: String(Number(m[3])) }) },
  { type: "date", re: re(`${EDGE}(\\d{1,2})/(\\d{1,2})/(\\d{4})${STOPS}`), parts: (m) => ({ d: String(Number(m[1])), m: String(Number(m[2])), y: m[3]! }) },
  { type: "date", re: re(`${EDGE}(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTHS})\\.?(?:,?\\s+(\\d{4}))?${STOPS}`), parts: (m) => some({ d: String(Number(m[1])), m: month(m[2]!), y: m[3] }) },
  { type: "date", re: re(`${EDGE}(${MONTHS})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?${STOPS}(?:,?\\s+(\\d{4})${STOPS})?`), parts: (m) => some({ d: String(Number(m[2])), m: month(m[1]!), y: m[3] }) },
  { type: "date", re: re(`${EDGE}(${MONTHS})\\s+(\\d{4})${STOPS}`), parts: (m) => ({ m: month(m[1]!), y: m[2]! }) },
  { type: "date", re: re(`${EDGE}Q([1-4])(?:\\s+(\\d{4}))?${STOPS}`), parts: (m) => some({ q: m[1], y: m[2] }) },
  { type: "date", re: re(`${EDGE}(spring|summer|autumn|winter)(?:\\s+(\\d{4}))?${STOPS}`), parts: (m) => some({ s: m[1]!.toLowerCase(), y: m[2] }) },
  // A month on its own needs its capital: "march" and "may" are also verbs.
  { type: "date", re: re(`(?<=[\\p{L}\\p{N},]\\s)(January|February|March|April|May|June|July|August|September|October|November|December)${STOPS}`, "gu"), parts: (m) => ({ m: month(m[1]!) }) },
  { type: "weekday", re: re(`${EDGE}(mon|tues|wednes|thurs|fri|satur|sun)days?${STOPS}`), parts: (m) => ({ day: m[1]!.toLowerCase() }) },
  { type: "time", re: re(`${EDGE}(\\d{1,2})(?:[:.](\\d{2}))?\\s?(am|pm)${STOPS}`), parts: (m) => ({ t: `${(Number(m[1]) % 12) + (m[3]!.toLowerCase() === "pm" ? 12 : 0)}:${m[2] ?? "00"}` }) },
  { type: "time", re: re(`${EDGE}(\\d{1,2}):(\\d{2})${STOPS}`), parts: (m) => ({ t: `${Number(m[1])}:${m[2]}` }) },
  { type: "money", re: re(`([£$€])\\s?(${N}${SCALE})${STOPS}`), parts: (m) => ({ cur: currency(m[1]!), n: amount(m[2]!) }) },
  { type: "money", re: re(`${EDGE}(${N}${SCALE})\\s?(pounds?|quid|dollars?|euros?|pence|p|gbp|usd|eur)${STOPS}`), parts: (m) => ({ cur: currency(m[2]!), n: amount(m[1]!) }) },
  { type: "percent", re: re(`${EDGE}(${N})\\s?(?:%|per ?cent${STOPS})`), parts: (m) => ({ n: amount(m[1]!) }) },
  { type: "version", re: re(`(?<![\\p{L}\\p{N}.])(?:v(\\d+(?:\\.\\d+)*)|(\\d+(?:\\.\\d+){2,}))${STOPS}`), parts: (m) => ({ v: m[1] ?? m[2] ?? "" }) },
  { type: "date", re: re(`${EDGE}((?:19|20)\\d{2})${STOPS}`), parts: (m) => ({ y: m[1]! }) },
  { type: "number", re: re(`${EDGE}(${N}${SCALE})${STOPS}`), parts: (m) => ({ n: amount(m[1]!) }) },
  { type: "number", re: re(`${EDGE}(${Object.keys(WORD_NUMBERS).join("|")})${STOPS}`), parts: (m) => ({ n: WORD_NUMBERS[m[1]!.toLowerCase()]! }) },
];

/** The patterns that can match a text without a digit: seasons, months, weekdays and numbers in words. */
const WORD_PATTERNS = VALUE_PATTERNS.filter((p) => ["spring in 2027", "in March", "on Monday", "five people"].some((x) => new RegExp(p.re.source, p.re.flags).test(x.replace(/ in \d+/, ""))));

const PERIODS: Record<string, string> = { monthly: "month", yearly: "year", annually: "year", annual: "year", weekly: "week", daily: "day", hourly: "hour" };
const stems = new Map<string, string>();

/** Stem with British and American spellings, and period words, brought together. */
export function wordKey(lower: string): string {
  const had = stems.get(lower);
  if (had !== undefined) return had;
  let w = PERIODS[lower] ?? lower;
  w = w.replace(/iz(e[sdr]?|ing|ation|ations)$/, "is$1").replace(/^(col|fav|behavi|lab|hon|neighb)our/, "$1or");
  w = stem(w);
  if (w.length > 3) w = w.replace(/e$/, "");
  if (stems.size < 20_000) stems.set(lower, w);
  return w;
}

/** The text without what never matters: case, spacing, the final full stop and curly quotes. Everything else counts. */
export const plainText = (s: string): string => s.trim().replace(/\s+/g, " ").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s?\.$/, "").toLowerCase();

/** Meaningful word stems of a text, for finding candidate lines quickly. Values appear as their digits. */
export function roughKeys(text: string): string[] {
  const out: string[] = [];
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) if (w !== "s" && !STOP.has(w) && !FILLER.has(w)) out.push(wordKey(w));
  return out;
}

/** "I", "my" and "the user" are one subject: the person whose memory this is. */
const USER_WORDS = new Set(["i", "me", "my", "mine", "myself"]);
export const USER = "@user";

/** What makes "user" a person and not a label on a thing. A short list on purpose: what is not in it is looked at more closely, or asked about. */
const USER_DOES = new Set(
  ("is was has had am can cannot could did does do may might must shall should will won would and or who whose " +
    "always never often only now just still no not once almost also usually rarely mostly normally generally regularly really currently recently " +
    "prefers wants likes dislikes loves hates works lives uses runs owns speaks thinks believes knows lets expects avoids " +
    "asked moved joined founded worked lived wanted agreed decided " +
    "became began bought broke brought built came chose drew drove fell felt flew found gave got grew heard held hurt kept knew learnt left lost made met paid quit ran read rode said sat saw sent shut slept sold spent spoke stood swore taught thought told took understood went wore wrote").split(" "),
);
/** After "user" and a word in -s: the word is a thing ("avatars are", "reviews were"). */
const IS_THING = /^\s+(?:are|were|is|was|have|has|had|will|must|should|can|may|do|does|start|end|run|take|show|say|suggest|happen|cost|expire)\b/i;
/** After "user", a word in -s and a preposition, what those things do: "avatars in Snoozly are stored". */
const THINGS_IN = /^\s+(?:for|in|at|of|on|from|by|with)\b.*\s(?:are|were|is|was|have|had|will|must|should|can)\b/i;
/** After "user" and a word in -s or -ed: what the person does it to ("reviews the invoices", "speaks Welsh"). */
const DOES_TO = /^\s+(?:(?:the|an?|his|her|their|my|its|our|that|every|all|both)\b|\p{Lu})/u;

/**
 * Whether "user" at this place is the person whose memory this is, and not a label on a product's things ("user accounts",
 * "the user guide"). There is no list of such things, so when the words around it do not settle it, the answer is "maybe".
 */
function isOwner(text: string, start: number, end: number, first: boolean): "yes" | "maybe" | "no" {
  const the = /\bthe\s+$/i.test(text.slice(0, start));
  if (!first && !the) return "no";
  const rest = text.slice(end);
  if (/^[-\u2010\u2011/]\p{L}/u.test(rest)) return "no";
  const next = /^\s+(\p{L}+)/u.exec(rest);
  if (!next) return "yes";
  const w = next[1]!.toLowerCase();
  const after = rest.slice(next[0].length);
  if (/^['\u2019]t\b/.test(after)) return "yes";
  if (USER_DOES.has(w)) return IS_THING.test(after) && /s$/.test(w) && !/^(?:is|was|has)$/.test(w) ? "no" : "yes";
  // A verb after "the user" ends in -s or -ed: "the user interface" is a thing.
  if (!/(?:[^s]s|[^e]ed)$/.test(w) || IS_THING.test(after) || THINGS_IN.test(after)) return "no";
  return the && (DOES_TO.test(after) || /^reports\s+to\b/.test(rest.trim())) ? "yes" : "maybe";
}

export function readStatement(text: string, entities: EntityIndex = new Map()): Statement {
  const taken: Item[] = [];
  const free = (s: number, e: number): boolean => taken.every((i) => e <= i.start || s >= i.end);
  for (const p of /\d/.test(text) ? VALUE_PATTERNS : WORD_PATTERNS) {
    p.re.lastIndex = 0;
    for (let m = p.re.exec(text); m; m = p.re.exec(text)) {
      const end = m.index + m[0].length;
      if (free(m.index, end)) taken.push({ t: `#${p.type}`, start: m.index, end, value: { type: p.type, parts: p.parts(m) }, name: false });
    }
  }

  interface Word {
    lower: string;
    cap: boolean;
    first: boolean;
    start: number;
    end: number;
  }
  const words: Word[] = [];
  for (const m of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    const start = m.index;
    const end = start + m[0].length;
    const before = text.slice(Math.max(0, start - 1), start);
    if (!free(start, end) || (/['\u2019]/.test(before) && /^(?:s|t|re|ve|ll|d|m)$/i.test(m[0]))) continue;
    words.push({ lower: m[0].toLowerCase(), cap: /^\p{Lu}/u.test(m[0]), first: words.length === 0 && taken.every((i) => i.start > start), start, end });
  }

  const items = [...taken];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    let hit: Entity | undefined;
    for (const e of entities.get(w.lower) ?? []) {
      // A lowercase single word is an ordinary word ("the launch"), even if a file is called that.
      if (e.words.length === 1 && !w.cap) continue;
      if ((hit === undefined || e.words.length > hit.words.length) && e.words.every((x, k) => words[i + k]?.lower === x && (k === 0 || /^(?:['\u2019]s)?[^\p{L}\p{N}]+$/u.test(text.slice(words[i + k - 1]!.end, words[i + k]!.start))))) hit = e;
    }
    if (hit) {
      items.push({ t: hit.token ?? hit.id, start: w.start, end: words[i + hit.words.length - 1]!.end, name: true, file: hit.id, ...(hit.as ? { as: hit.as } : {}), ...(hit.loose ? { loose: true } : {}) });
      i += hit.words.length - 1;
      continue;
    }
    const owner = USER_WORDS.has(w.lower) ? "yes" : w.lower === "user" ? isOwner(text, w.start, w.end, w.first) : "no";
    if (owner !== "no") {
      items.push(owner === "yes" ? { t: USER, start: w.start, end: w.end, name: true } : { t: USER, start: w.start, end: w.end, name: false, loose: true });
      continue;
    }
    if (STOP.has(w.lower) || FILLER.has(w.lower)) continue;
    items.push({ t: wordKey(w.lower), start: w.start, end: w.end, name: w.cap && (!w.first || words[i + 1]?.cap === true) });
  }
  items.sort((a, b) => a.start - b.start);

  const lower = text.toLowerCase();
  STATE_VERB.lastIndex = 0;
  const verb = STATE_VERB.exec(text);
  return {
    text,
    items,
    negated: NEGATION.test(text),
    past: PAST.test(text),
    hedges: new Set((text.match(HEDGE) ?? []).filter((h) => h !== "May").map((h) => h.toLowerCase())),
    directions: new Set(lower.match(DIRECTION) ?? []),
    change: CHANGE.test(text),
    verbAt: verb ? verb.index : -1,
    cited: citedValues(text, items),
  };
}

/** Values the line names as the old ones. */
function citedValues(text: string, items: Item[]): Set<Item> {
  const out = new Set<Item>();
  const values = items.filter((i) => i.value);
  values.forEach((v, i) => {
    const before = text.slice(Math.max(0, v.start - 40), v.start).toLowerCase();
    if (/(?:up from|down from|instead of|rather than|\bnot|\bwas|\bwere|previously|formerly|replacing|replaces|no longer|used to be)\s+(?:on |at |in |the )*$/.test(before)) out.add(v);
    const next = values[i + 1];
    if (next && next.t === v.t && /\bfrom\s+(?:the )?$/.test(before) && /\bto\s+(?:the )?$/.test(text.slice(v.end, next.start).toLowerCase())) out.add(v);
  });
  return out;
}

/** "less" and "more" compare how specific `a` is: "3 March" is less than "3 March 2027". */
export type ValueRelation = "equal" | "less" | "more" | "different";

export function compareValues(a: Value, b: Value): ValueRelation {
  if (a.type !== b.type) return "different";
  let less = false;
  let more = false;
  for (const k of new Set([...Object.keys(a.parts), ...Object.keys(b.parts)])) {
    const x = a.parts[k];
    const y = b.parts[k];
    if (x === undefined) less = true;
    else if (y === undefined) more = true;
    else if (x !== y) return "different";
  }
  // "March" and "2027" share no part, so neither says the other.
  if (less && more) return "different";
  return less ? "less" : more ? "more" : "equal";
}

/** The two values measure the same kind of thing: same type and, for money, the same currency. */
export function sameUnit(a: Value, b: Value): boolean {
  return a.type === b.type && a.parts.cur === b.parts.cur;
}
