// How a new fact relates to a stored line. This only finds candidates and says why each one is worth a look; it never
// decides anything. Shared words cannot tell "the same thing, new value" from "another true fact", so the calling
// agent, which has read the conversation, makes that judgement (docs/v3-contracts.md, contract D).
import { compareValues, sameUnit, type Item, type Statement, type ValueRelation } from "./statement.ts";

export type Relation =
  /** It seems to say no more than the stored line. Exact: no less either. */
  | { kind: "same"; exact: boolean }
  /** The new fact is the stored line with detail added. */
  | { kind: "richer" }
  /** Related: perhaps an update, perhaps another fact. */
  | { kind: "ask"; why: string; score: number }
  | { kind: "none" };

const NONE: Relation = { kind: "none" };

/** Words after a shared start that narrow the claim, so the shorter line is not simply a part of the longer one. */
const NARROWING = /^[^\p{L}\p{N}]*(?:for|if|unless|except|only|when|while|during|until|but|or|without|before|after)(?![\p{L}\p{N}])/iu;
/** Predicates that normally have one answer at a time, so a different answer is probably an update. */
const ONE_ANSWER =
  /\b(?:works? (?:at|for|in|from)|working (?:at|for)|lives? in|living in|based (?:in|at)|located (?:in|at)|reports? to|reporting to|married to|led by|run by|owned by|managed by|built (?:with|in|on)|hosted (?:on|by|in|at)|written in|runs on|moved to|name is|called|known as|status is|deadline is|owner is|lead is|provider is|address is|title is|role is|favourite [\p{L} ]+ is|favorite [\p{L} ]+ is)\b/iu;
const ROLE = /\b(?:head|lead|leads|ceo|cto|cfo|coo|manager|manages|owner|owns|director|chair|captain|main contact|contact|responsible|in charge|founder)\b/i;
/** Changes that end something, not just add to it. */
const LEFT_BEHIND = /\b(?:left|leaves|leaving|no longer|moved (?:from|to)|moves (?:from|to)|switched|switches|replaced|replaces|renamed|stopped|became|becomes|promoted|took over|takes over|changed|instead|cancell?ed|dropped|migrated|used to)\b/i;

/** The job a line names, e.g. "head of growth" or "cto". */
function roleOf(text: string): string | undefined {
  return /\b(?:(?:head|director|vp) of \p{L}+(?: \p{L}+)?(?=\s+(?:at|for|and|on|since|from|in|is)\b|[.,;]|$)|c[a-z]o(?![\p{L}])|managing director)/iu.exec(text)?.[0].toLowerCase();
}

/** "a month" and "a year" are units: a price in the other one is still a price of the same thing. */
const PERIOD = new Set(["hour", "day", "week", "month", "quarter", "year"]);

/** Everyday words for one attribute. Only used to ask, never to act. */
const ALIKE: Array<[string, RegExp]> = [
  ["cost", /^(?:cost|pric|price|charg|charge|fee)$/],
  ["launch", /^(?:launch|liv|live|ship|releas|release)$/],
  ["staff", /^(?:staff|employe|employee|headcount|peopl|people)$/],
];
const alike = (t: string): string => ALIKE.find(([, re]) => re.test(t))?.[0] ?? t;

/** "morning meetings" and "meetings in the morning": the moved word gained or lost a plain "in" or "of", and nothing gives an order such as "to" or "over". */
function plainReorder(a: string, b: string): boolean {
  const count = (t: string): number => (t.match(/\b(?:in|of|at|on|for)\b/gi) ?? []).length;
  return Math.abs(count(a) - count(b)) === 1 && !/\b(?:to|from|over|than|by|with|before|after|above|below|under|not|and|or)\b/i.test(`${a} ${b}`);
}

interface Pair {
  a: Item;
  b: Item;
  rel: ValueRelation;
}

/** Longest common subsequence of the two item lists: values pair up by type, words by stem. */
function align(a: Item[], b: Item[]): { pairs: Array<[number, number]>; onlyA: number[]; onlyB: number[] } {
  const w = b.length + 1;
  const table = new Uint16Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * w + j] = a[i]!.t === b[j]!.t ? 1 + table[(i + 1) * w + j + 1]! : Math.max(table[(i + 1) * w + j]!, table[i * w + j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  const onlyA: number[] = [];
  const onlyB: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i]!.t === b[j]!.t) pairs.push([i++, j++]);
    else if (j >= b.length || (i < a.length && table[(i + 1) * w + j]! >= table[i * w + j + 1]!)) onlyA.push(i++);
    else onlyB.push(j++);
  }
  return { pairs, onlyA, onlyB };
}

const words = (s: Statement): Item[] => s.items.filter((i) => !i.value);
const setOf = (items: Item[]): Set<string> => new Set(items.map((i) => i.t));

function overlap(a: ReadonlySet<string>, b: ReadonlySet<string>): { shared: number; jaccard: number } {
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  const union = a.size + b.size - shared;
  return { shared, jaccard: union === 0 ? 0 : shared / union };
}

function subset(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/** Each side has a direction word the other lacks: "moved to Leeds", "moved from Leeds". */
function directionsClash(a: Statement, b: Statement): boolean {
  return !subset(a.directions, b.directions) && !subset(b.directions, a.directions);
}

/** Names a line is about, including a capitalised first word. */
function names(s: Statement): Set<string> {
  const out = setOf(s.items.filter((i) => i.name));
  const first = s.items[0];
  if (first && !first.value) out.add(first.t);
  return out;
}

/** Text between the end of the item before `at` and the end of the line. */
function tail(s: Statement, at: number): string {
  return s.text.slice(at === 0 ? 0 : s.items[at - 1]!.end);
}

/** The items at `idx` are the end of the list, with nothing shared after them. */
const isTail = (idx: number[], length: number): boolean => idx.every((x, k) => x === length - idx.length + k);

/** Same subject: the first item is the same known name, or the same word. */
export function sameSubject(a: Statement, b: Statement): "yes" | "maybe" | "no" {
  const x = a.items[0];
  const y = b.items[0];
  // "There are 4 open roles", "There are 5 open roles": the subject is what is counted.
  if (x?.value && y?.value) return x.t === y.t && a.items[1] !== undefined && a.items[1].t === b.items[1]?.t ? "maybe" : "no";
  if (!x || !y || x.value || y.value || x.t !== y.t) return "no";
  // "Sam Example" and "Sam Patel" share a first word only.
  const [x2, y2] = [a.items[1], b.items[1]];
  const run = (i: Item | undefined, prev: Item, text: string): string | undefined =>
    i && i.name && !i.value && !prev.t.startsWith("@") && /^\s+$/.test(text.slice(prev.end, i.start)) ? i.t : undefined;
  const xn = run(x2, x, a.text);
  const yn = run(y2, y, b.text);
  if (xn !== undefined && yn !== undefined && xn !== yn) return "no";
  return Boolean(x.loose) !== Boolean(y.loose) || x.as !== y.as || xn !== yn ? "maybe" : "yes";
}

/** Compares a new fact with a stored line. */
export function compareStatements(fresh: Statement, stored: Statement): Relation {
  const a = fresh.items;
  const b = stored.items;
  if (a.length === 0 || b.length === 0) return NONE;
  const { pairs, onlyA, onlyB } = align(a, b);
  const valuePairs: Pair[] = [];
  for (const [i, j] of pairs) {
    const x = a[i]!;
    const y = b[j]!;
    if (x.value && y.value) valuePairs.push({ a: x, b: y, rel: compareValues(x.value, y.value) });
  }
  const different = valuePairs.filter((p) => p.rel === "different");
  const subject = sameSubject(fresh, stored);
  const wordsOverlap = overlap(setOf(words(fresh)), setOf(words(stored)));
  const wholeSame = onlyA.length === 0 && onlyB.length === 0;
  const mood = fresh.negated === stored.negated && fresh.past === stored.past;
  const settled = subset(fresh.hedges, stored.hedges) && subset(stored.hedges, fresh.hedges);
  // "Snoozly" and "Snoozly Kids" may be two names of one file and still two things.
  const otherName = pairs.some(([i, j]) => a[i]!.as !== b[j]!.as);
  const straight = !otherName && mood && settled && !directionsClash(fresh, stored);

  // 1. A repeat: nothing differs, or one ordinary word moved ("meetings in the morning", "morning meetings").
  if (straight && different.length === 0) {
    const less = valuePairs.some((p) => p.rel === "less");
    const more = valuePairs.some((p) => p.rel === "more");
    if (wholeSame && !(less && more)) return more ? { kind: "richer" } : { kind: "same", exact: !less };
    const moved = onlyA.length === 1 && onlyB.length === 1 ? [a[onlyA[0]!]!, b[onlyB[0]!]!] : undefined;
    if (moved && moved[0]!.t === moved[1]!.t && !moved[0]!.name && !moved[0]!.value && subject === "yes" && onlyA[0] !== 0 && !less && !more && plainReorder(fresh.text, stored.text)) {
      return { kind: "same", exact: false };
    }
  }
  // One line is the other with an ending: detail added, unless the ending narrows it.
  if (!otherName && mood && !directionsClashStrict(fresh, stored, onlyA, onlyB) && different.length === 0 && subject === "yes" && pairs.length >= 2) {
    if (onlyA.length === 0 && onlyB.length > 0 && isTail(onlyB, b.length) && !valuePairs.some((p) => p.rel === "more")) {
      if (!NARROWING.test(tail(stored, onlyB[0]!)) && subset(stored.hedges, fresh.hedges)) return { kind: "same", exact: false };
    }
    if (onlyB.length === 0 && onlyA.length > 0 && isTail(onlyA, a.length) && !valuePairs.some((p) => p.rel === "less")) {
      if (!NARROWING.test(tail(fresh, onlyA[0]!)) && subset(fresh.hedges, stored.hedges) && !fresh.change) return { kind: "richer" };
    }
  }

  // 2. Related enough to ask.
  const namesShared = overlap(names(fresh), names(stored)).shared > 0;
  if (subject === "no" && !namesShared) {
    // Two names from one file, e.g. "Snoozly" and its alias "the app".
    if (a[0]!.file !== undefined && a[0]!.file === b[0]!.file) {
      const changed = LEFT_BEHIND.test(fresh.text) && words(fresh).some((i) => i.name && !i.file && b.some((j) => j.t === i.t));
      if (changed || (wordsOverlap.shared >= 3 && wordsOverlap.jaccard >= 0.4)) return { kind: "ask", why: "it may be the same thing under another name", score: Math.max(wordsOverlap.jaccard, 0.4) };
    }
  }
  if (subject === "no") {
    // One job, two holders, whether or not both lines also name the company.
    const [r, q] = [roleOf(fresh.text), roleOf(stored.text)];
    if (r && r === q && !fresh.negated && !stored.negated && !stored.past) return { kind: "ask", why: "someone else is recorded in the same role", score: 0.6 };
    if (different.length === 0 && onlyA.length > 0 && onlyB.length > 0 && isHead(onlyA) && isHead(onlyB) && pairs.length > 0 && ROLE.test(fresh.text) && ROLE.test(stored.text)) {
      return { kind: "ask", why: "someone else is recorded in the same role", score: 0.6 };
    }
    if (!namesShared) return NONE;
  }
  const about = (s: Statement): Set<string> => setOf(words(s).filter((i) => !i.name && !PERIOD.has(i.t)).map((i) => ({ ...i, t: alike(i.t) })));
  const attribute = overlap(about(fresh), about(stored));
  const score = wordsOverlap.jaccard;
  if (!mood && wordsOverlap.jaccard >= 0.5 && attribute.shared > 0) {
    return { kind: "ask", why: fresh.negated !== stored.negated ? "one says it is so and the other that it is not" : "one is about now and the other about the past", score };
  }
  if (subject !== "no" && otherAnswer(fresh, stored)) return { kind: "ask", why: "a different answer to the same thing", score: Math.max(score, 0.5) };
  if (different.length > 0 && attribute.shared > 0 && attribute.jaccard >= 0.5) {
    return { kind: "ask", why: "the same thing with a different value", score };
  }
  // The same words up to a value that differs: "Nodlo charges 6 pounds a month", "Nodlo charges 5 pounds a month and is our closest rival".
  const firstSplit = pairs.findIndex(([i, j], k) => i !== k || j !== k || (a[i]!.value && compareValues(a[i]!.value!, b[j]!.value!) === "different"));
  const split = pairs[firstSplit];
  const at = split && a[split[0]]!.value;
  // A bare number counts whatever comes next: 12 partners is no update to 40 testers.
  const counted = !at || !["number", "percent"].includes(at.type) || a[split[0] + 1]?.t === b[split[1] + 1]?.t;
  if (split && counted && subject !== "no" && split[0] === firstSplit && split[1] === firstSplit && firstSplit >= 1 && (firstSplit >= 2 || (fresh.verbAt >= 0 && verbWord(fresh) === verbWord(stored)))) {
    return { kind: "ask", why: "the same thing with a different value", score: Math.max(score, 0.5) };
  }
  const freshValues = new Set(a.filter((i) => i.value).map((i) => i.t));
  const sharedType = b.some((i) => i.value && freshValues.has(i.t));
  if (sharedType && namesShared && attribute.shared > 0 && attribute.jaccard >= 0.5 && !valuesAllEqual(fresh, stored)) {
    return { kind: "ask", why: "the same thing with a different value", score };
  }
  if (different.length === 0 && onlyA.length > 0 && onlyB.length > 0 && subject !== "no" && oneRun(onlyA) && oneRun(onlyB)) {
    const after = a.length - 1 - onlyA[onlyA.length - 1]!;
    if (oneAnswer(fresh, a[onlyA[0]!]!) && oneAnswer(stored, b[onlyB[0]!]!)) return { kind: "ask", why: "a different answer to something that usually has one", score: Math.max(score, 0.5) };
    if (after > 0 && onlyA[0]! > 0 && onlyA.length <= 2 && onlyB.length <= 2) return { kind: "ask", why: "the same wording with one part changed", score };
  }
  if (fresh.change && attribute.shared > 0 && (subject !== "no" || attribute.shared > 1)) {
    return { kind: "ask", why: "the new fact says something changed", score };
  }
  // "Priya has moved from CTO to product" and "Priya is CTO": a change about something this line mentions.
  if (LEFT_BEHIND.test(fresh.text) && subject !== "no" && fresh.items.some((i, k) => k > 0 && !i.value && i.t !== a[0]!.t && b.some((j, m) => m > 0 && j.t === i.t))) {
    return { kind: "ask", why: "the new fact says something changed", score: Math.max(score, 0.4) };
  }
  if (oneAnswer(fresh) && oneAnswer(stored) && subject !== "no" && predicate(fresh) === predicate(stored) && !valuesAllEqual(fresh, stored, true)) {
    return { kind: "ask", why: "a different answer to something that usually has one", score: Math.max(score, 0.4) };
  }
  if (different.length === 0 && wordsOverlap.jaccard >= 0.7) return { kind: "ask", why: "it may say the same thing in other words", score };
  return NONE;
}

/** "Snoozly's database is Postgres" and "Snoozly's database is MySQL": the same words up to the answer, however long that is. */
function otherAnswer(fresh: Statement, stored: Statement): boolean {
  const [a, b] = [fresh.items, stored.items];
  let k = 0;
  while (k < a.length && k < b.length && a[k]!.t === b[k]!.t && (!a[k]!.value || compareValues(a[k]!.value!, b[k]!.value!) !== "different")) k++;
  const [x, y] = [a[k], b[k]];
  if (!x || !y) return false;
  const before = (s: Statement, at: Item): string => s.text.slice(s.items[k - 1]?.end ?? 0, at.start);
  const both = (re: RegExp): boolean => re.test(before(fresh, x)) && re.test(before(stored, y));
  // "The user prefers tabs" and "The user prefers spaces". Longer preferences are mostly about different things.
  if (k === 2 && a.length === 3 && b.length === 3 && /\bprefers?$/i.test(fresh.text.slice(0, a[1]!.end)) && /\bprefers?$/i.test(stored.text.slice(0, b[1]!.end))) return true;
  // An attribute has to be named: "Dana Wray is Welsh" and "Dana Wray is a designer" are two facts. So are when and where.
  const when = (i: Item): boolean => ["date", "weekday", "time"].includes(i.value?.type ?? "");
  const attribute = (i: Item): boolean => !i.value && (!i.name || /^\p{Lu}{2,}$/u.test(fresh.text.slice(i.start, i.end)) || /['\u2019]s\s+$/.test(fresh.text.slice(0, i.start)));
  return k >= 2 && a.slice(1, k).some(attribute) && when(x) === when(y) && both(/\b(?:is|are|was|were)\b/i);
}

/** Direction words that differ inside the shared part; a longer ending may bring its own ("... to Sam"). */
function directionsClashStrict(fresh: Statement, stored: Statement, onlyA: number[], onlyB: number[]): boolean {
  const cut = (s: Statement, idx: number[]): string => (idx.length > 0 ? s.text.slice(0, idx[0] === 0 ? 0 : s.items[idx[0]! - 1]!.end) : s.text);
  const dirs = (text: string): Set<string> => new Set(text.toLowerCase().match(/\b(?:from|to|by|for|with|before|after|above|below|over|under|until|since|into)\b/g) ?? []);
  const x = dirs(cut(fresh, onlyA));
  const y = dirs(cut(stored, onlyB));
  return !(subset(x, y) && subset(y, x));
}

const isHead = (idx: number[]): boolean => idx.every((x, k) => x === k);
const oneRun = (idx: number[]): boolean => idx.every((x, k) => k === 0 || x === idx[k - 1]! + 1);

function valuesAllEqual(a: Statement, b: Statement, orNone = false): boolean {
  const x = a.items.filter((i) => i.value);
  const y = b.items.filter((i) => i.value);
  if (x.length === 0 && y.length === 0) return !orNone;
  return x.length === y.length && x.every((v, i) => ["equal", "less", "more"].includes(compareValues(v.value!, y[i]!.value!)));
}

function predicate(s: Statement): string {
  return (ONE_ANSWER.exec(s.text)?.[0] ?? "").toLowerCase().replace(/\bworks?\b/, "work").replace(/ (?:at|for)$/, "");
}

/** The line has a one-answer predicate, and (with `item`) the changed part comes after it. */
function oneAnswer(s: Statement, item?: Item): boolean {
  const m = ONE_ANSWER.exec(s.text);
  if (m) return item === undefined || item.start >= m.index + m[0].length - 1;
  if (item === undefined) return false;
  // "Sam is head of design": a role named after "is".
  const between = s.text.slice(0, s.text.length);
  return ROLE.test(between) && s.verbAt >= 0 && item.start > s.verbAt;
}

function verbWord(s: Statement): string {
  const w = /^[a-z]+/i.exec(s.text.slice(s.verbAt))?.[0].toLowerCase() ?? "";
  return w === "are" ? "is" : w === "have" ? "has" : w.replace(/s$/, "");
}

/** What a price or count is measured over: "a month", "per year", "weekly". */
function rate(s: Statement): string {
  const out = new Set<string>();
  for (const m of s.text.toLowerCase().matchAll(/(?:\b(?:an?|per|each|every)\s+|\/\s?)(hour|day|week|month|quarter|year)\b|\b(hourly|daily|weekly|monthly|quarterly|yearly|annually)\b/g)) {
    out.add(m[1] ?? (m[2] === "daily" ? "day" : m[2] === "annually" ? "year" : m[2]!.replace(/ly$/, "")));
  }
  return [...out].sort().join(" ");
}

/**
 * Why a fact with the same topic key must not replace its current line without a question, or null. The key is the
 * caller's own word that both are one attribute. Only plain contradictions stop it: another subject, one side negated,
 * past or a mere possibility, or values of different units.
 */
export function keyConflict(fresh: Statement, stored: Statement): string | null {
  if (sameSubject(fresh, stored) === "no" && overlap(names(fresh), names(stored)).shared === 0) return "the two lines name different subjects";
  if (fresh.negated !== stored.negated) return "one of the two lines says that something is not so";
  if (!subset(fresh.hedges, stored.hedges)) return "the new fact reads as a plan or a possibility, not a settled change";
  if (fresh.past !== stored.past && fresh.cited.size === 0 && !fresh.change) return "one is about now and the other about the past";
  const x = fresh.items.filter((i) => i.value && !fresh.cited.has(i));
  const y = stored.items.filter((i) => i.value);
  if (x.length !== y.length || !x.every((i, k) => sameUnit(i.value!, y[k]!.value!)) || (x.length > 0 && rate(fresh) !== rate(stored))) return "their values are of different kinds or units";
  return null;
}
