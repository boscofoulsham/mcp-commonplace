// Finds current lines that disagree: the same topic key twice, or two lines about the same thing
// with a different amount, time, date or person, where nobody closed the older one. Word overlap
// only, no model, so it says "looks replaced", shows both values and leaves the choice to the reader.
import type { Prepared } from "../consolidate/similarity.ts";
import { tokenise } from "../search.ts";
import type { RetrievalDoc } from "../types.ts";
import { keyScope, type LineIndex } from "./lines.ts";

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
  if (/\b(?:per|a|each) month\b|\bmonthly\b/i.test(rest)) period.add("month");
  if (/\b(?:per|a|each) year\b|\b(?:annual|yearly)\b/i.test(rest)) period.add("year");
  const take = (re: RegExp, kind: string, norm: (m: string) => string = (m) => m.toLowerCase().replace(/[\s,]+/g, "")): void => {
    rest = rest.replace(re, (m) => {
      put(kinds, kind, norm(m));
      return " , ";
    });
  };
  const money = (m: string): string => m.toLowerCase().replace(/pounds?|gbp|[£$€\s,]|dollars?|euros?|usd|eur/g, "").replace(/\.0+$/, "").replace(/thousand/, "k").replace(/million/, "m");
  take(DATE, "date");
  take(DAY_MONTH, "date");
  rest = rest.replace(LABEL, (m, num: string) => {
    put(labels, m.toLowerCase().replace(/[\s\d]+/g, ""), num);
    return " , ";
  });
  take(TIME, "time");
  take(MONEY, "money", money);
  take(PERCENT, "percent", (m) => m.replace(/[^\d.]/g, ""));
  take(WEEKDAY, "weekday", (m) => m.toLowerCase().replace(/s$/, ""));
  for (const m of rest.matchAll(COUNT)) {
    const unit = tokenise(m[2]!)[0];
    if (unit) put(kinds, PEOPLE.has(unit) ? "n:people" : `n:${unit}`, WORD_NUMBERS[m[1]!.toLowerCase()] ?? m[1]!.replace(/[,.]$/, "").replaceAll(",", ""));
  }
  take(EVERY, "every");
  return { kinds, labels, period };
}

function disjointKinds(a: Values, b: Values): string[] {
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

interface Side {
  doc: RetrievalDoc;
  prep: Prepared;
  topic: Set<string>;
  values: Values;
  changed: boolean;
}

const NOT_NAMES = new RegExp(`^(?:${MONTH}|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)$`, "i");

/** Whether `a` names someone or something `b` does not mention. The first word is skipped: it is a capital in any line. */
function hasOwnName(a: Side, b: Side): boolean {
  return [...a.doc.text.matchAll(/(?<=[\p{L}\p{N},;:'\u2019)]\s+)\p{Lu}[\p{L}\p{N}]+/gu)].some(([w]) => !NOT_NAMES.test(w) && tokenise(w).some((t) => !b.prep.set.has(t) && !CHANGE.has(t) && !UNITS.has(t)));
}

const REPORTS_TO = /^(\p{Lu}[\p{L}'-]+)\b.*?\b(?:reports|moved|reporting)\b.*?\b(?:to|under)\s+(\p{Lu}[\p{L}'-]+)/u;
const LEADS = /\b(?:leads?|leading|owns?|runs)\b/gi;

/** "X leads Y", when the line says that once: who (capitalised words before the verb) and what (stemmed words after it). */
function leads(text: string): { who: Set<string>; what: Set<string> } | null {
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

export class UpdateFinder {
  private readonly sides = new Map<RetrievalDoc, Side>();
  private readonly index: LineIndex;

  constructor(index: LineIndex) {
    this.index = index;
  }

  private side(doc: RetrievalDoc): Side | null {
    const have = this.sides.get(doc);
    if (have) return have;
    const prep = this.index.prepared.get(doc);
    if (!prep) return null;
    const topic = new Set([...prep.content].filter((t) => !CHANGE.has(t) && !UNITS.has(t)));
    const side: Side = { doc, prep, topic, values: valuesOf(doc.text), changed: [...prep.set].some((t) => CHANGE.has(t)) };
    this.sides.set(doc, side);
    return side;
  }

  /** How sure we are that one of the two replaced the other, or 0. Dates must differ; order does not matter. */
  score(x: RetrievalDoc, y: RetrievalDoc): number {
    const dx = lineDate(x);
    const dy = lineDate(y);
    if (!dx || !dy || dx === dy) return 0;
    if (x.key && y.key && x.key !== y.key) return 0;
    if (x.key && y.key && keyScope(x.path) !== keyScope(y.path) && keyScope(x.path) && keyScope(y.path)) return 0;
    const a = this.side(dx < dy ? x : y);
    const b = this.side(dx < dy ? y : x);
    if (!a || !b) return 0;
    const ra = REPORTS_TO.exec(a.doc.text);
    const rb = REPORTS_TO.exec(b.doc.text);
    if (ra && rb && ra[1] === rb[1] && ra[2] !== rb[2]) return 0.9;

    const oa = leads(a.doc.text);
    const ob = oa && leads(b.doc.text);
    if (oa && ob && [...oa.what].every((t) => ob.what.has(t)) && oa.what.size === ob.what.size && ![...ob.who].some((n) => oa.who.has(n))) return 0.8;

    for (const [name, la] of a.values.labels) {
      const lb = b.values.labels.get(name);
      if (lb && ![...la].some((v) => lb.has(v))) return 0;
    }
    if (a.values.period.size > 0 && b.values.period.size > 0 && ![...a.values.period].some((p) => b.values.period.has(p))) return 0;

    // The rent in Leeds and the rent in Hull are two facts, not an old and a new one.
    if (hasOwnName(a, b) && hasOwnName(b, a)) return 0;

    const sa = this.index.files.get(a.doc.path)!.subject;
    const sb = this.index.files.get(b.doc.path)!.subject;
    const idf = (t: string): number => Math.max(this.index.idf(t), 0.05);
    // Words both lines really use, not ones they get from their files' names.
    let written = 0;
    let writtenWeight = 0;
    const inside = (p: Side, q: Side, qs: Set<string>): { share: number; keyShared: boolean } => {
      let all = 0;
      let hit = 0;
      let top = 0;
      let topHit = false;
      for (const t of p.topic) {
        const w = idf(t);
        const shared = q.topic.has(t) || qs.has(t);
        all += w;
        if (shared) hit += w;
        // The most telling word must be shared, or "the coach costs" and "Premium costs" would pair up.
        if (w > top + 1e-9 || (Math.abs(w - top) <= 1e-9 && shared)) {
          top = Math.max(top, w);
          topHit = shared;
        }
      }
      return { share: all > 0 ? hit / all : 0, keyShared: topHit };
    };
    for (const t of a.topic) {
      if (!b.topic.has(t)) continue;
      written++;
      writtenWeight += idf(t);
    }
    if (written === 0) return 0;
    const ab = inside(a, b, sb);
    const ba = inside(b, a, sa);
    const best = ab.share * (ab.keyShared ? 1 : 0.7) >= ba.share * (ba.keyShared ? 1 : 0.7) ? ab : ba;
    const other = best === ab ? ba : ab;
    const small = best === ab ? a : b;
    // "The team is 18 people" and "The support team is 6 people": one word is not a subject across files.
    if (small.topic.size < 2 && a.doc.path !== b.doc.path) return 0;
    const smallWeight = [...small.topic].reduce((n, t) => n + idf(t), 0);
    if (writtenWeight < 0.4 * smallWeight) return 0;

    const kinds = disjointKinds(a.values, b.values);
    const changed = b.changed;
    if (kinds.length > 0 && (changed || a.prep.negated === b.prep.negated)) {
      // "joined in June" and "grew to five agents in October": the date only says when the other thing happened.
      if (kinds.length === 1 && kinds[0] === "date" && [...b.values.kinds.keys()].some((k) => !a.values.kinds.has(k))) return 0;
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
  partners(doc: RetrievalDoc): { doc: RetrievalDoc; score: number }[] {
    const side = this.side(doc);
    if (!side) return [];
    const out: { doc: RetrievalDoc; score: number }[] = [];
    const tried = new Set<RetrievalDoc>([doc]);
    for (const t of side.topic) {
      const list = this.index.postings.get(t) ?? [];
      if (list.length > MAX_POSTINGS && side.topic.size > 2) continue;
      for (const other of list) {
        if (tried.has(other)) continue;
        tried.add(other);
        const score = this.score(doc, other);
        if (score > 0) out.push({ doc: other, score });
      }
    }
    return out.sort((p, q) => q.score - p.score || (p.doc.id < q.doc.id ? -1 : 1));
  }
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAY_NAME = "(?:mon|tues|wednes|thurs|fri|satur|sun)day";
/** Something still to come. "By" is not here: it says who did a thing far more often than when it is due. */
const PLANNED = /\b(?:will|until|due|planned|starts?|expires?|closes|(?:target|launch|launches|close|closing|deadline)(?!\s+(?:customers?|market|audience|users?|group|budget|price|team|plan)\b))\b/gi;
/** "by 3 March", "by the end of March": the text up to the date. */
const DUE_BY = new RegExp(`\\bby(?:\\s+(?:the|end|start|beginning|middle|of|early|mid|late|about|around|on|${WEEKDAY_NAME},?))*[\\s-]*$`, "i");
/** A date after one of these says when a thing was decided or written down. "Must be approved" is still a plan, and so is "set for". */
const RECORDED = new RegExp(
  "\\b(?:(?<!\\bbe\\s|-)(?:approved|agreed|decided|chosen|picked|hired|appointed|founded|built|written|made|introduced|confirmed|recorded|noted|dated|updated|reviewed|checked|measured|announced|set(?!\\s+(?:for|to)\\b))|decision|according to|as of)\\b",
  "gi",
);
/** The thing happened, wherever the line says so. */
const OVER = /\b(?<!\bbe\s)(?:was|were|had|ran|ended|closed|completed|joined|left|launched|filed|called|signed|took|since|raised|moved|changed|renamed|shipped|passed|delivered|finished|opened|started)\b/i;

function lastMatch(re: RegExp, text: string): { from: number; to: number } | null {
  const m = [...text.matchAll(re)].at(-1);
  return m ? { from: m.index, to: m.index + m[0].length } : null;
}

/** Whether the words around a date say something falls due then. The nearest one decides. */
function isDue(before: string, after: string): boolean {
  const recorded = lastMatch(RECORDED, before);
  const by = DUE_BY.exec(before);
  // "Approved by the end of March 2026" is over; "the report is due by" and "to be agreed by" are not.
  if (by) return !recorded || before.slice(recorded.to, by.index).trim() !== "";
  const plan = lastMatch(PLANNED, before);
  if (plan) return !recorded || plan.from > recorded.from;
  // "On 1 June 2026 the shop will open."
  const opening = new RegExp(`^\\s*(?:(?:on|in|from|${WEEKDAY_NAME}),?\\s+)*$`, "i").test(before);
  const next = opening ? after.search(PLANNED) : -1;
  return next >= 0 && after.slice(0, next).search(RECORDED) < 0;
}

/** The day a plan in this line fell due, when every date in it is before `today` and nothing says it happened. */
export function passedDate(text: string, today: string): string | null {
  if (OVER.test(text)) return null;
  let latest = "";
  let due = "";
  for (const m of text.matchAll(DATE)) {
    let iso = m[0];
    if (!m[4]) {
      const month = MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1;
      // A month with no day is over when the month is. Day 0 of the next month is its last day.
      const day = m[1] ? Number(m[1]) : new Date(Date.UTC(Number(m[3]), month, 0)).getUTCDate();
      iso = `${m[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
    if (iso > latest) latest = iso;
    // Only the date's own sentence counts.
    const before = text.slice(0, m.index).split(/[.;!?]\s/).at(-1)!;
    const after = text.slice(m.index + m[0].length).split(/[.;!?](?:\s|$)/, 1)[0]!;
    if (iso > due && isDue(before, after)) due = iso;
  }
  return due && latest < today ? due : null;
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
