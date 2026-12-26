// Guesses which current lines may be an old and a new value: two lines about the same thing with a
// different amount, time, date or person, where nobody closed the older one. Word overlap only, no
// model, so it is often wrong. It may put a mark on a line; it must never hide, move or judge one.
import type { Prepared } from "../consolidate/similarity.ts";
import { tokenise } from "../search.ts";
import type { RetrievalDoc } from "../types.ts";
import { keyScope, underOtherHeading, type LineIndex } from "./lines.ts";

/** Words that say a value changed. They are not part of what a line is about. */
const CHANGE = new Set(
  tokenise("now moved move raised raise lowered extended extend changed change replaced switched grown instead since longer back updated revised new renamed delayed postponed brought forward currently current still"),
);

/** Units and filler that carry a value but not a subject. */
const UNITS = new Set(
  tokenise(
    "day days week weeks weekly month months monthly quarter quarterly year years yearly annual annually hour hours minute minutes percent pound pounds pence dollar dollars euro euros k m bn gbp usd eur p " +
      "until people person staff employees about around roughly nearly over under each every once twice up least most than more less only also will would should can may per any been being were had did got said says s t",
  ),
);

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DATE = new RegExp(`\\b(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+)?(${MONTH})\\s+(\\d{4})\\b|\\b(\\d{4})-(\\d{2})-(\\d{2})\\b`, "gi");
const DAY_MONTH = new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}\\b`, "gi");
const TIME = /\b\d{1,2}(?::\d{2}\s*(?:am|pm)?|\s*(?:am|pm))\b/gi;
const MONEY = /[£$€]\s?\d[\d,.]*\s?(?:k|m|bn|million|thousand)?\b|\b\d[\d,.]*\s?(?:k|m|million|thousand)?\s?(?:pounds?|pence|dollars?|euros?|p|gbp|usd|eur)\b/gi;
const PERCENT = /\b\d[\d.]*\s?(?:%|per ?cent\b)/gi;
const EVERY = /\b(?:every (?:other )?(?:\w+ )?(?:day|week|month|quarter|year)s?|(?:once|twice|two times|three times) an? (?:day|week|month|quarter|year)|daily|weekly|fortnightly|monthly|quarterly|yearly|annually)\b/gi;
const WEEKDAY = /\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b/gi;
const LABEL = /\b(?:wave|phase|version|round|stage|part|step|tier|level|day|week|v|q)\s?(\d+)\b/gi;
const COUNT = /\b(\d[\d,.]*|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)[\s-]+(?:(?:working|open|unused|paid|full|registered)\s+)?([a-z]{3,})/gi;

const WORD_NUMBERS: Record<string, string> = Object.fromEntries("one two three four five six seven eight nine ten eleven twelve".split(" ").map((w, i) => [w, String(i + 1)]));
const PEOPLE = new Set(["people", "staff", "employee", "person"]);

interface Values {
  /** Kind of value to the values of that kind, normalised. */
  kinds: Map<string, Set<string>>;
  /** "wave 2", "day 30": names of things, not values that change. */
  labels: Map<string, Set<string>>;
  /** Billing or reporting period named, so a monthly and a yearly price are different facts. */
  period: Set<string>;
}

function put(map: Map<string, Set<string>>, kind: string, value: string): void {
  const s = map.get(kind);
  if (s) s.add(value);
  else map.set(kind, new Set([value]));
}

/** The typed values in a line. Each match is taken out of the text, so 2027 in a date is not also a count. */
export function valuesOf(text: string): Values {
  const kinds = new Map<string, Set<string>>();
  const labels = new Map<string, Set<string>>();
  const period = new Set<string>();
  let rest = text.replace(/[’']s\b/g, "");
  const digits = /\d/.test(rest);
  if (/\b(?:per|a|each) month\b|\bmonthly\b/i.test(rest)) period.add("month");
  if (/\b(?:per|a|each) year\b|\b(?:annual|yearly)\b/i.test(rest)) period.add("year");
  const take = (re: RegExp, kind: string, norm: (m: string) => string = (m) => m.toLowerCase().replace(/[\s,]+/g, "")): void => {
    rest = rest.replace(re, (m) => {
      put(kinds, kind, norm(m));
      return " , ";
    });
  };
  const money = (m: string): string => m.toLowerCase().replace(/pounds?|gbp|[£$€\s,]|dollars?|euros?|usd|eur/g, "").replace(/\.0+$/, "").replace(/thousand/, "k").replace(/million/, "m");
  // These all start from a digit or need one, and many lines have none.
  if (digits) {
    take(DATE, "date");
    take(DAY_MONTH, "date");
    rest = rest.replace(LABEL, (m, num: string) => {
      put(labels, m.toLowerCase().replace(/[\s\d]+/g, ""), num);
      return " , ";
    });
    take(TIME, "time");
    take(MONEY, "money", money);
    take(PERCENT, "percent", (m) => m.replace(/[^\d.]/g, ""));
  }
  take(WEEKDAY, "weekday", (m) => m.toLowerCase().replace(/s$/, ""));
  for (const m of rest.matchAll(COUNT)) {
    const unit = tokenise(m[2]!)[0];
    if (unit) put(kinds, PEOPLE.has(unit) ? "n:people" : `n:${unit}`, WORD_NUMBERS[m[1]!.toLowerCase()] ?? m[1]!.replace(/[,.]$/, "").replaceAll(",", ""));
  }
  take(EVERY, "every");
  return { kinds, labels, period };
}

const NONE: readonly string[] = [];

function disjointKinds(a: Values, b: Values): readonly string[] {
  if (a.kinds.size === 0 || b.kinds.size === 0) return NONE;
  const out: string[] = [];
  for (const [kind, va] of a.kinds) {
    const vb = b.kinds.get(kind);
    if (!vb) continue;
    const [small, large] = va.size <= vb.size ? [va, vb] : [vb, va];
    // One set inside the other adds detail; it does not contradict.
    if ([...small].some((v) => !large.has(v))) out.push(kind);
  }
  return out;
}

export function lineDate(d: RetrievalDoc): string {
  return d.from ?? d.at ?? "";
}

/** What the text of one line says by itself. */
interface Reading {
  doc: RetrievalDoc;
  prep: Prepared;
  topic: Set<string>;
  reportsTo: { who: string; to: string } | null;
  leads: Leads | null;
  values: Values;
  changed: boolean;
  /** Stemmed words of the names in the line, once somebody asked. */
  names?: string[];
}

/** The topic of a line in the same order, with the weight of each word in this memory, and the sum of the weights. */
interface Weighed {
  words: { t: string; w: number }[];
  total: number;
}

/** Kept as long as the line itself, so a write does not make every other line be read again. */
const readings = new WeakMap<RetrievalDoc, Reading>();

function reading(doc: RetrievalDoc, prep: Prepared): Reading {
  let r = readings.get(doc);
  if (!r) {
    const reports = REPORTS_TO.exec(doc.text);
    r = {
      doc,
      prep,
      topic: new Set([...prep.content].filter((t) => !CHANGE.has(t) && !UNITS.has(t))),
      reportsTo: reports && { who: reports[1]!, to: reports[2]! },
      leads: leads(doc.text),
      values: valuesOf(doc.text),
      changed: [...prep.set].some((t) => CHANGE.has(t)),
    };
    readings.set(doc, r);
  }
  return r;
}

const NOT_NAMES = new RegExp(`^(?:${MONTH}|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)$`, "i");

/** Stemmed words of the names in a line. The first word is skipped: it is a capital in any line. */
function nameWords(text: string): string[] {
  const out = new Set<string>();
  for (const [w] of text.matchAll(/(?<=[\p{L}\p{N},;:'\u2019)]\s+)\p{Lu}[\p{L}\p{N}]+/gu)) {
    if (!NOT_NAMES.test(w)) for (const t of tokenise(w)) if (!CHANGE.has(t) && !UNITS.has(t)) out.add(t);
  }
  return [...out];
}

/** Whether `a` names someone or something `b` does not mention. */
function hasOwnName(a: Reading, b: Reading): boolean {
  a.names ??= nameWords(a.doc.text);
  return a.names.some((t) => !b.prep.set.has(t));
}

const REPORTS_TO = /^(\p{Lu}[\p{L}'-]+)\b.*?\b(?:reports|moved|reporting)\b.*?\b(?:to|under)\s+(\p{Lu}[\p{L}'-]+)/u;
const LEADS = /\b(?:leads?|leading|owns?|runs)\b/gi;

interface Leads {
  who: Set<string>;
  what: Set<string>;
}

/** "X leads Y", when the line says that once: who (capitalised words before the verb) and what (stemmed words after it). */
function leads(text: string): Leads | null {
  const verbs = [...text.matchAll(LEADS)];
  const verb = verbs[0];
  if (!verb || verbs.length !== 1) return null;
  const after = text.slice(verb.index + verb[0].length).split(/[,.;:]|\s(?:and|with|by|for|from|in|on|at|while|because)\s/i, 1)[0] ?? "";
  const who = new Set([...text.slice(0, verb.index).matchAll(/\p{Lu}[\p{L}'-]+/gu)].map((m) => m[0]));
  const what = new Set(tokenise(after).filter((t) => !UNITS.has(t) && !CHANGE.has(t)));
  return who.size > 0 && what.size > 0 ? { who, what } : null;
}

/** Overlap needed when nothing in the newer line says it changed, and when something does. */
const OVERLAP = 0.7;
const OVERLAP_CHANGED = 0.52;
/** A word in more lines than this says too little to look for partners through it. */
const MAX_POSTINGS = 80;

interface Partner {
  doc: RetrievalDoc;
  score: number;
}

/** What the finder worked out for one line index. It depends on nothing else, so later briefs on the same memory reuse it. */
const known = new WeakMap<LineIndex, { weighed: Map<RetrievalDoc, Weighed>; partners: Map<RetrievalDoc, readonly Partner[]> }>();

export class UpdateFinder {
  private readonly weighed: Map<RetrievalDoc, Weighed>;
  private readonly found: Map<RetrievalDoc, readonly Partner[]>;
  private readonly index: LineIndex;

  constructor(index: LineIndex) {
    this.index = index;
    let k = known.get(index);
    if (!k) known.set(index, (k = { weighed: new Map(), partners: new Map() }));
    this.weighed = k.weighed;
    this.found = k.partners;
  }

  private read(doc: RetrievalDoc): Reading | null {
    const prep = this.index.prepared.get(doc);
    return prep ? reading(doc, prep) : null;
  }

  private weigh(r: Reading): Weighed {
    let w = this.weighed.get(r.doc);
    if (!w) {
      const words = [...r.topic].map((t) => ({ t, w: Math.max(this.index.idf(t), 0.05) }));
      w = { words, total: words.reduce((n, x) => n + x.w, 0) };
      this.weighed.set(r.doc, w);
    }
    return w;
  }

  /** How sure we are that one of the two replaced the other, or 0. Dates must differ; order does not matter. */
  score(x: RetrievalDoc, y: RetrievalDoc): number {
    const dx = lineDate(x);
    const dy = lineDate(y);
    if (!dx || !dy || dx === dy) return 0;
    const a = this.read(dx < dy ? x : y);
    const b = this.read(dx < dy ? y : x);
    if (!a || !b) return 0;
    // First the check that nearly every pair fails: no two values of one kind that differ, and no two statements of who
    // leads or reports to whom.
    const va = a.values;
    const vb = b.values;
    const kinds = disjointKinds(va, vb);
    if (kinds.length === 0 && !(a.reportsTo && b.reportsTo) && !(a.leads && b.leads)) return 0;
    if (underOtherHeading(x, y)) return 0;
    if (x.key && y.key && x.key !== y.key) return 0;
    if (x.key && y.key && keyScope(x.path) !== keyScope(y.path) && keyScope(x.path) && keyScope(y.path)) return 0;
    const ra = a.reportsTo;
    const rb = b.reportsTo;
    if (ra && rb && ra.who === rb.who && ra.to !== rb.to) return 0.9;

    const oa = a.leads;
    const ob = b.leads;
    if (oa && ob && [...oa.what].every((t) => ob.what.has(t)) && oa.what.size === ob.what.size && ![...ob.who].some((n) => oa.who.has(n))) return 0.8;

    // Past here only different values of one kind count.
    if (kinds.length === 0) return 0;

    for (const [name, la] of va.labels) {
      const lb = vb.labels.get(name);
      if (lb && ![...la].some((v) => lb.has(v))) return 0;
    }
    if (va.period.size > 0 && vb.period.size > 0 && ![...va.period].some((p) => vb.period.has(p))) return 0;

    // Words both lines really use, not ones they get from their files' names.
    let written = 0;
    let writtenWeight = 0;
    const wa = this.weigh(a);
    const wb = this.weigh(b);
    for (const { t, w } of wa.words) {
      if (!b.topic.has(t)) continue;
      written++;
      writtenWeight += w;
    }
    if (written === 0) return 0;
    // The check on the shorter line below, for whichever of the two it turns out to be.
    if (writtenWeight < 0.4 * Math.min(wa.total, wb.total)) return 0;

    // The rent in Leeds and the rent in Hull are two facts, not an old and a new one.
    if (hasOwnName(a, b) && hasOwnName(b, a)) return 0;

    const sa = this.index.files.get(a.doc.path)!.subject;
    const sb = this.index.files.get(b.doc.path)!.subject;
    const inside = (p: Weighed, q: Reading, qs: Set<string>): { share: number; keyShared: boolean } => {
      let hit = 0;
      let top = 0;
      let topHit = false;
      for (const { t, w } of p.words) {
        const shared = q.topic.has(t) || qs.has(t);
        if (shared) hit += w;
        // The most telling word must be shared, or "the coach costs" and "Premium costs" would pair up.
        if (w > top + 1e-9 || (Math.abs(w - top) <= 1e-9 && shared)) {
          top = Math.max(top, w);
          topHit = shared;
        }
      }
      return { share: p.total > 0 ? hit / p.total : 0, keyShared: topHit };
    };
    const ab = inside(wa, b, sb);
    const ba = inside(wb, a, sa);
    const best = ab.share * (ab.keyShared ? 1 : 0.7) >= ba.share * (ba.keyShared ? 1 : 0.7) ? ab : ba;
    const other = best === ab ? ba : ab;
    const small = best === ab ? a : b;
    // "The team is 18 people" and "The support team is 6 people": one word is not a subject across files.
    if (small.topic.size < 2 && a.doc.path !== b.doc.path) return 0;
    if (writtenWeight < 0.4 * (best === ab ? wa : wb).total) return 0;

    const changed = b.changed;
    if (changed || a.prep.negated === b.prep.negated) {
      // "joined in June" and "grew to five agents in October": the date only says when the other thing happened.
      if (kinds.length === 1 && kinds[0] === "date" && [...vb.kinds.keys()].some((k) => !va.kinds.has(k))) return 0;
      if (!best.keyShared && !changed) return 0;
      if (best.share < (changed ? OVERLAP_CHANGED : OVERLAP)) return 0;
      // A short line inside a long one shares its few words by chance, so the long one must agree a little too.
      if (other.share < (changed ? 0.25 : 0.4)) return 0;
      if ((best.share + other.share) / 2 < 0.42) return 0;
      if (written < 2 && other.share < 0.6 && best.share < 0.9) return 0;
      return (best.share + other.share) / 2 + (changed ? 0.1 : 0);
    }
    return 0;
  }

  /** Lines that look like another value of the same thing, best first. */
  partners(doc: RetrievalDoc): readonly Partner[] {
    const have = this.found.get(doc);
    if (have) return have;
    const read = this.read(doc);
    if (!read) return [];
    const out: Partner[] = [];
    this.found.set(doc, out);
    const { topic, values, reportsTo, leads: leading } = read;
    // Nothing in the line that another line could hold a newer value of (see score).
    if (values.kinds.size === 0 && !reportsTo && !leading) return out;
    const tried = new Set<RetrievalDoc>([doc]);
    for (const t of topic) {
      const list = this.index.postings.get(t) ?? [];
      if (list.length > MAX_POSTINGS && topic.size > 2) continue;
      for (const other of list) {
        if (tried.has(other)) continue;
        tried.add(other);
        const score = this.score(doc, other);
        if (score > 0) out.push({ doc: other, score });
      }
    }
    out.sort((p, q) => q.score - p.score || (p.doc.id < q.doc.id ? -1 : 1));
    return out;
  }
}

/** Who has a job is said with these in every file, so sharing one does not make two lines about one thing. */
const ROLE = new Set(tokenise("run runs lead leads own owns owner manage manages handle handles"));

/**
 * Lines with one topic key, split into sets that are about one thing. A key with a dot names its
 * subject ("hiring.open-roles"). A bare one ("owner") may be used in any file, so across files the
 * lines must also share words that are not the key itself.
 */
export function splitByKey(index: LineIndex, docs: RetrievalDoc[]): RetrievalDoc[][] {
  const key = docs[0]?.key ?? "";
  if (key.includes(".")) return [docs];
  const keyWords = new Set(tokenise(key));
  const topic = (d: RetrievalDoc): string[] => [...(index.prepared.get(d)?.content ?? [])].filter((t) => !keyWords.has(t) && !ROLE.has(t) && !UNITS.has(t) && !CHANGE.has(t));
  const topics = new Map(docs.map((d) => [d, topic(d)]));
  const place = (d: RetrievalDoc): string => keyScope(d.path) ?? d.path;
  const same = (a: RetrievalDoc, b: RetrievalDoc): boolean => {
    if (place(a) === place(b)) return true;
    const [ta, tb] = [topics.get(a)!, topics.get(b)!];
    const shared = ta.filter((t) => tb.includes(t)).length;
    return shared > 0 && shared * 2 >= Math.min(ta.length, tb.length);
  };
  let sets: RetrievalDoc[][] = [];
  for (const d of docs) {
    const joins = sets.filter((s) => s.some((o) => same(d, o)));
    sets = [...sets.filter((s) => !joins.includes(s)), [...joins.flat(), d]];
  }
  return sets;
}
