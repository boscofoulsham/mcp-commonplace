// Pairs of current lines that may be an old and a new value of one fact, where the later one was written as a plain
// new line instead of with memory_supersede. Deterministic, no model, no I/O.
//
// It gives one of three answers for an ordered pair:
//   "same_key"  one topic key in one file, which is the documented conflict. The only pair that search folds.
//   "check"     the newer line may replace the older one, or both may be true. Search leaves both where they are and
//               makes each name the other; the calling agent, which understands the words, decides.
//   undefined   two facts.
// Wording never leads to more than "check". Earlier versions tried to prove a new value from the words, and each
// of them hid true lines (docs/retrieval-v3.md).
import { tokenise } from "../search.ts";
import type { FactLine, RetrievalDoc } from "../types.ts";

/** What the check needs to know about a line. RetrievalDoc and (with a path and file name) FactLine both fit. */
export type UpdateLine = Pick<FactLine, "text" | "tag" | "at" | "from" | "key" | "section"> & {
  path: string;
  fileName: string;
};

/** Lines longer than this hold several facts or a story; comparing them as one fact would mislead. */
const MAX_CHARS = 400;

const words = (s: string): string[] => s.split(" ");
const MONTHS = new Map(
  words("january february march april may june july august september october november december").flatMap((m, i) => [
    [m, i + 1] as const,
    [m.slice(0, 3), i + 1] as const,
  ]),
);
const NUMBER_WORDS = new Map(words("zero one two three four five six seven eight nine ten eleven twelve").map((w, i) => [w, i]));

function amount(raw: string): string {
  const m = /([\d,]*\.?\d+)\s?(k|m|bn)?/i.exec(raw);
  if (!m) return raw;
  const scale = { k: 1e3, m: 1e6, bn: 1e9 }[(m[2] ?? "").toLowerCase()] ?? 1;
  return String(Math.round(Number(m[1]!.replace(/,/g, "")) * scale * 100) / 100);
}

function clock(raw: string): string {
  const m = /^(\d{1,2})(?:[:.](\d{2}))?\s?(am|pm)?$/i.exec(raw);
  if (!m) return raw;
  const half = (m[3] ?? "").toLowerCase();
  const h = (Number(m[1]) % (half ? 12 : 24)) + (half === "pm" ? 12 : 0);
  return `${h}:${m[2] ?? "00"}`;
}

const stems = (s: string): Set<string> => new Set(tokenise(s));

const WEEKDAYS = new Set(words("monday tuesday wednesday thursday friday saturday sunday mondays tuesdays wednesdays thursdays fridays saturdays sundays"));
const DURATIONS = new Set(words("second seconds minute minutes hour hours day days week weeks month months year years"));
/** "phase 2", "week 3 of the course": the number names the subject, it is not a value of it. */
const LABELS = new Set(words("phase tier level step stage version release sprint cohort batch chapter section room floor part round class classes ios android"));

/** Words that announce a change. In the newer line they make a looser match acceptable. */
const CUE =
  /\b(?:now|no longer|instead|(?:moved|switched|changed|migrated|raised|increased|cut|reduced|lowered|dropped|pushed|slipped|extended|rose|went up|went down|up|down|back|forward) (?:from .{1,60}? )?to|replaced|replaces|taken over|took over|renamed)\b/i;
/** The cues that say what happened to one value. "Now" alone does not: "the pillow now costs 35" says nothing of the pillow case. */
const STRONG_CUE = /\b(?:moved|switched|changed|raised|increased|cut|reduced|lowered|dropped|pushed|slipped|extended|rose|went up|went down) (?:from .{1,60}? )?to\b/i;
/** Words of change and filler, skipped when looking for lines on one subject. */
const FILLER = stems(
  "now currently current new newly no longer not never instead move moved switch switched change changed migrate migrated raise raised increase increased cut reduce reduced lower lowered drop dropped push pushed slip slipped extend extended rise rose go goes went up down back forward replace replaced take taken took over rename renamed still already about around roughly nearly almost only just per each every least most more than under up been being were will would can could should must may might get gets got make makes set reach reached stand stands long length away hold holds kept keep today pounds pound gbp dollars dollar euros euro pence percent cent if so then also but all any there here they them he she his her us run runs running use uses used using",
);
/** Statuses: a line holding a different one of these about the same subject is an update. */
const STATUS = new Map(
  (
    [
      ["planned", "planned scheduled upcoming"],
      ["draft", "draft drafted"],
      ["talks", "negotiation negotiating"],
      ["pending", "pending awaiting waiting unresolved unconfirmed"],
      ["beta", "beta alpha"],
      ["live", "live launched shipped available active running"],
      ["paused", "paused frozen suspended"],
      ["ended", "cancelled canceled stopped retired discontinued scrapped ended"],
      ["agreed", "approved signed confirmed agreed"],
      ["refused", "rejected declined refused"],
      ["open", "open vacant"],
      ["closed", "closed filled"],
      ["fixed", "fixed resolved"],
      ["done", "finished completed done"],
    ] as const
  ).flatMap(([s, ws]) => words(ws).map((w) => [w, s] as const)),
);
const NEGATION = /\b(?:not|no longer|never|cannot|no)\b|n't\b/i;
/** Verbs that end the subject of a plain sentence: what stands before them says what the line is about. */
const VERB =
  /^(?:is|are|was|were|has|have|had|will|must|can|should|may|costs?|runs?|goes|go|went|gets?|got|starts?|ends?|closes?|opens?|works?|uses?|takes?|covers?|includes?|holds?|needs?|moved|switched|raised|reached|slipped|dropped|reports?|leads?|owns?|manages?|hosts?|heads?|handles?|approves?|launch(?:es)?|lasts?|expires?|lives?|turns?|sits?|stands?|keeps?|stored?|prefers?|wants?|likes?)$/i;
/** One holder at a time: "Farid leads the design team" and "Greta leads the design team" cannot both be current. */
const ROLE = /\b(?:leads?|owns?|runs?|manages?|hosts?|heads?|handles?|chairs?|(?:has )?taken over|took over|responsible for|in charge of)\b/i;
/** Things that happen more than once: another date is another event, not a correction. */
const EVENT = /\b(?:met|visited|spoke|called|presented|attended|covered|lasted|shipped|happened|interviewed|said|told|asked|ran|tested|scored|weighed|ordered|placed|bought|sold|donated|took(?! over))\b/i;
/** The same as a noun ("Order of 500 units", "has a dentist appointment on 4 June"), and "Farid paid Hanbury", not "the paid plan". */
const REPEAT =
  /^(?!(?:the|our|my|his|her|their) )(?:\p{L}+ )?paid |(?:^|\b(?:an?|another|had|has) (?:[\p{L}-]+ )?)(?:orders?|invoices?|payments?|refunds?|donations?|grants?|deliver(?:y|ies)|shipments?|meetings?|calls?|interviews?|appointments?|visits?|trips?|sessions?|workouts?|class|gym) (?:of|for|from|with|at|in|on|to)\b/iu;
/** The newer line says that it adds to what was there. */
const ADDS = /\b(?:also|another|additional|additionally|as well|too)\b/i;
/** The newer line says that the old value is gone. "Now" does not: "now stocked by Penrose" may be one more shop. */
const REPLACES = /\b(?:no longer|instead|replaced|replaces|taken over|took over|renamed|(?:moved|switched|changed|migrated) (?:.{1,60}? )?to)\b/i;
/** Relations that hold several names at once: customers, shops, languages, supported apps. */
const LIST =
  /\b(?:includ(?:es?|ing)|supports?|works? (?:well )?with|worked with|uses?|stock(?:s|ed)|sells?|sold|ships? to|comes? in|available|compatible|integrat\p{L}+|connects?|syncs?|speaks?|sponsor(?:s|ed)|published|translated|interested|allergic|likes?|customers|clients|competitors|investors|partners|suppliers|stockists|sponsors|(?<!\b(?:main|primary|only|default) )(?:customer|client|competitor|investor|partner|supplier|stockist|sponsor))\b/iu;
/** Relations that hold one name at a time without saying so: "run by", "lives in", "the default region is". */
const SINGLE =
  /\b(?:led|run|owned|managed|hosted|headed|handled|chaired) by\b|\b(?:reports? to|lives? in|based in|located in|hosted on)\b|^(?:(?:[Tt]he|[Oo]ur|[Mm]y|[Hh]is|[Hh]er|[Tt]heir|[Ii]ts|\p{L}+(?: \p{L}+)?'s) (?:[^\s.]+ ){1,8}?)(?:is|was) (?:now )?(?:(?:in|at|called|named|on (?=\p{L}+days?\b)) ?)?(?:the )?\p{Lu}/u;

/** Before the verb, after it, or after the first value ("Runway is 16 months | at the current burn rate"). */
type Place = "subject" | "rest" | "tail";

interface Analysis {
  /** Stemmed words that say what the line is about, with where each first stands. */
  content: Map<string, Place>;
  /** Content words written with a capital that is not just the start of the sentence. */
  proper: Set<string>;
  /** The first content word: a name there cannot be told from a capitalised sentence start. */
  first: string | undefined;
  /** Values by kind, leaving out the old value in "from X to Y". */
  values: Map<string, Set<string>>;
  /** Those old values, by kind: "from 60 to 120" is an update of a line that says 60, and of no other. */
  replaces: Map<string, string>;
  /** Numbered names: "phase 2", "P1", "v2". They narrow a subject wherever they stand. */
  labels: Set<string>;
  statuses: Set<string>;
  negated: boolean;
  cue: boolean;
  strongCue: boolean;
  role: boolean;
  event: boolean;
  adds: boolean;
  replacesOld: boolean;
  list: boolean;
  single: boolean;
}

const TOKEN =
  /[£$€]\s?\d[\d,]*(?:\.\d+)?\s?(?:k|m|bn)?\b|\d{4}-\d{2}-\d{2}|\d{1,2}[:.]\d{2}\s?(?:am|pm)?(?![\d%])|\d{1,2}\s?(?:am|pm)\b|\d[\d,]*(?:\.\d+)?\s?%|\d[\d,]*(?:\.\d+)?(?:st|nd|rd|th|k|m|bn)?(?![\p{L}\d])|[\p{L}\d]+(?:'s)?/giu;

function analyse(text: string): Analysis {
  const out: Analysis = {
    content: new Map(),
    proper: new Set(),
    first: undefined,
    values: new Map(),
    replaces: new Map(),
    labels: new Set(),
    statuses: new Set(),
    negated: NEGATION.test(text),
    cue: CUE.test(text),
    strongCue: STRONG_CUE.test(text),
    role: ROLE.test(text),
    // "The call was pushed to 9 May" is the same call; without such words two dates are two calls.
    event: EVENT.test(text) || (REPEAT.test(text) && !STRONG_CUE.test(text)),
    adds: ADDS.test(text),
    replacesOld: REPLACES.test(text),
    list: LIST.test(text),
    single: SINGLE.test(text),
  };
  const toks = [...text.matchAll(TOKEN)].map((m) => m[0]);
  const low = toks.map((t) => t.toLowerCase());
  let inSubject = true;
  /** Token index from which words are the tail: past the value and, for a count, the noun it counts. */
  let tailFrom = Infinity;
  const place = (i: number): Place => (i >= tailFrom ? "tail" : inSubject ? "subject" : "rest");
  const old: [string, string][] = [];
  const addMoney = (value: string, unit: string, i: number): void => {
    // A price in pounds and one in euros are two prices, so each currency is a kind of its own.
    const currency = /^(?:£|pounds?|gbp|pence)/.test(unit) ? "gbp" : /^(?:€|euros?)/.test(unit) ? "eur" : "usd";
    addValue(`money ${currency}`, value, i);
  };
  const addValue = (kind: string, value: string, i: number): void => {
    if (tailFrom === Infinity) tailFrom = i + (kind === "count" ? 2 : 1);
    // "from 60 to 120": 60 is the old value. Kept only if it is all there is ("true from 3 March").
    if ((low[i - 1] === "from" && low.slice(i, i + 5).includes("to")) || low[i - 1] === "was" || (low[i - 1] === "of" && low[i - 2] === "instead")) {
      old.push([kind, value]);
      return;
    }
    const set = out.values.get(kind);
    if (set) set.add(value);
    else out.values.set(kind, new Set([value]));
  };
  const addContent = (word: string, i: number): void => {
    for (const s of tokenise(word)) {
      if (FILLER.has(s)) continue;
      if (!out.content.has(s)) out.content.set(s, place(i));
      if (i > 0 && /^\p{Lu}/u.test(word)) out.proper.add(s);
      out.first ??= s;
    }
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    const l = low[i]!;
    const next = low[i + 1] ?? "";
    if (/^[£$€]/.test(t)) addMoney(amount(t), t, i);
    else if (/^\d{4}-\d{2}-\d{2}$/.test(t)) addValue("date", `${Number(t.slice(5, 7))}-${Number(t.slice(8))}`, i);
    else if (/%$/.test(t)) addValue("percent", amount(t), i);
    else if (/^\d{1,2}[:.]\d{2}\s?(?:am|pm)?$/.test(l) && (/[:apm]/.test(l) || low[i - 1] === "at") || /^\d{1,2}\s?(?:am|pm)$/.test(l)) addValue("time", clock(l), i);
    else if (/^\d/.test(t) || NUMBER_WORDS.has(l)) {
      if (/^\d+\p{L}/u.test(t) && !/^\d[\d,.]*(?:st|nd|rd|th|k|m|bn)$/i.test(t)) {
        addContent(t, i); // "3d", "2fa": a name with a digit in it
        continue;
      }
      const n = NUMBER_WORDS.has(l) ? String(NUMBER_WORDS.get(l)) : amount(l.replace(/(?:st|nd|rd|th)$/, ""));
      const month = MONTHS.get(next);
      const before = low[i - 1] ?? "";
      if (month !== undefined) {
        addValue("date", `${month}-${n}`, i);
        i++;
      } else if (MONTHS.has(before) && Number(n) <= 31) {
        // "March 14": the month was read as a value of its own; make it the full date.
        out.values.get("date")?.delete(`${MONTHS.get(before)}-`);
        addValue("date", `${MONTHS.get(before)}-${n}`, i - 1);
      } else if (LABELS.has(before)) out.labels.add(`${before} ${n}`);
      else if (/^20\d\d$/.test(t)) addValue("year", n, i);
      else if (/^(?:pounds?|gbp|dollars?|euros?|pence)$/.test(next)) addMoney(n, next, i);
      else if (/^(?:percent|pc)$/.test(next) || (next === "per" && low[i + 2] === "cent")) addValue("percent", n, i);
      else if (DURATIONS.has(next)) {
        addValue("duration", `${n} ${next.replace(/s$/, "")}`, i);
        i++;
      } else addValue("count", n, i);
    } else if (MONTHS.has(l) && l !== "mar" && l !== "sep" && l !== "dec" && (l !== "may" || /^M/.test(t) && i > 0)) addValue("date", `${MONTHS.get(l)}-`, i);
    else if (WEEKDAYS.has(l)) addValue("weekday", l.replace(/s$/, ""), i);
    else if (/^\p{L}+\d+$/u.test(l)) out.labels.add(l); // "P1", "Q3", "v2"
    else if (STATUS.has(l) && !(inSubject && i < 2)) out.statuses.add(STATUS.get(l)!);
    else {
      if (inSubject && i > 0 && VERB.test(l)) inSubject = false;
      addContent(l === "monthly" ? "month" : l === "weekly" ? "week" : l === "yearly" || l === "annual" ? "year" : t, i);
    }
  }
  for (const [kind, value] of old) {
    if (out.values.has(kind)) out.replaces.set(kind, value);
    else out.values.set(kind, new Set([value]));
  }
  return out;
}

/** Analyses are kept per line object: corpus docs are frozen and shared, so repeated searches reuse them. */
const cache = new WeakMap<object, Analysis>();
function analysisOf(line: UpdateLine): Analysis {
  let a = cache.get(line);
  if (!a) {
    a = analyse(line.text);
    cache.set(line, a);
  }
  return a;
}

const dateOf = (l: Pick<UpdateLine, "at" | "from">): string => l.from ?? l.at ?? "";

/**
 * Whether two sets of values of one kind disagree. When one has more values it usually holds more facts, not a new
 * value; only a line that announces a change may differ in number, and then the two must share nothing.
 */
function differ(a: ReadonlySet<string>, b: ReadonlySet<string>, cue = false): boolean {
  if (a.size !== b.size) return cue && ![...a].some((v) => b.has(v));
  for (const v of a) if (!b.has(v)) return true;
  return false;
}

/** The person or project a path belongs to: "people/alex.md", "projects/snoozly"; undefined for shared files. */
function ownerOf(path: string): string | undefined {
  if (path.startsWith("people/")) return path;
  const m = /^projects\/[^/]+/.exec(path);
  return m?.[0];
}

/** Whether both lines can be about one subject, going by where they are filed. */
function sameContext(a: UpdateLine, b: UpdateLine, sharedWords: number): boolean {
  if (a.path === b.path) {
    // Under two headings, a short match may be two subjects: "Price is 14 pounds" under Wholesale and under Retail.
    return !a.section || !b.section || a.section === b.section || sharedWords >= 3;
  }
  const oa = ownerOf(a.path);
  const ob = ownerOf(b.path);
  if (oa && ob && oa !== ob) return false;
  // Across files the line itself must name the person or project its own file is about.
  const named = (l: UpdateLine): boolean => {
    if (!ownerOf(l.path)) return true;
    const c = analysisOf(l).content;
    return tokenise(l.fileName).some((t) => c.has(t));
  };
  return sharedWords >= 1 && named(a) && named(b);
}

/** What the newer line may be to the older one: see the top of this file. */
export type UpdateGrade = "same_key" | "check";

/** "snoozly.launch-date" names its subject; "birthday" or "owner" means something else in each file. */
export const isDotted = (key: string): boolean => key.includes(".");

/**
 * Whether `newer` may give a new value for `older`. Order matters only for words of change ("now", "moved to"), which
 * count in the newer line. Dates are not checked here: the caller decides which line is newer.
 */
export function gradeUpdate(older: UpdateLine, newer: UpdateLine): UpdateGrade | undefined {
  if (older.text === newer.text) return undefined;
  if (older.key && newer.key) {
    if (older.key !== newer.key) return undefined;
    if (older.path === newer.path) return "same_key";
    if (isDotted(older.key)) return "check";
    // A plain key in two files says nothing, so the words decide, as for lines without one.
  }
  return mayUpdate(older, newer) ? "check" : undefined;
}

function mayUpdate(older: UpdateLine, newer: UpdateLine): boolean {
  if (older.text.length > MAX_CHARS || newer.text.length > MAX_CHARS) return false;
  const a = analysisOf(older);
  const b = analysisOf(newer);
  if (b.adds && !b.replacesOld) return false;
  if (a.labels.size !== b.labels.size || [...a.labels].some((l) => !b.labels.has(l))) return false;
  let shared = 0;
  for (const w of a.content.keys()) if (b.content.has(w)) shared++;
  if (shared === 0) return false;
  if (!sameContext(older, newer, shared)) return false;

  const restA = [...a.content.keys()].filter((w) => !b.content.has(w));
  const restB = [...b.content.keys()].filter((w) => !a.content.has(w));
  const extra = restA.length + restB.length;

  // Which kinds of value differ. Two kinds at once ("September churn 4%", "October churn 5%") are two facts.
  let changed: string | undefined;
  let changes = 0;
  for (const [kind, va] of a.values) {
    const vb = b.values.get(kind);
    if (!vb) continue;
    if (differ(va, vb, b.cue)) {
      changed = kind;
      changes++;
    } else if (va.size !== vb.size) return false;
  }
  if (changes > 1) return false;
  // Most slots can hold several names or weekdays, so another one counts as a new value only if the slot holds one at a
  // time or the newer line says the old one is gone. For a weekday "now" will do ("the team now meets on Thursday").
  const oneAtATime = b.replacesOld || (!a.list && !b.list && a.single && b.single);
  if (changed === "weekday" && !oneAtATime && !b.cue) return false;
  if (changed && ((a.event && b.event) || a.negated !== b.negated)) return false;
  // A value only one line has narrows it as a word does: "opens at 9am", "opens at 11am on Sundays".
  const sameKinds = a.values.size === b.values.size && [...a.values.keys()].every((k) => b.values.has(k));

  if (changed) {
    const from = b.replaces.get(changed);
    if (from !== undefined && !a.values.get(changed)!.has(from)) return false;
    if (extra === 0 && sameKinds) return true;
    if (extra > 3) return false;
    if (restA.length > 0 && restB.length > 0) {
      // Different words on both sides: two subjects. The exception is a line that announces a change and
      // differs only in what follows the value ("16 months at this burn rate", "now 10 months without the round").
      const tailOnly = restA.every((w) => a.content.get(w) === "tail") && restB.every((w) => b.content.get(w) === "tail");
      return b.cue && shared >= 2 && tailOnly;
    }
    // One line says more: "4 pounds" and "9 pounds for express" are a rule and its exception. A word of change in the
    // newer line makes that worth asking ("must now be uploaded within 14 days, or the claim may be refused").
    const narrower = restA.some((w) => a.content.get(w) === "subject") || restB.some((w) => b.content.get(w) === "subject");
    return from !== undefined || (b.strongCue && shared >= 3) || (b.cue && !narrower);
  }

  // Same values, or none: a status, a yes or no, or a name may have changed. Extra words make an exception here too:
  // "the shop is open", "the shop is closed on bank holidays".
  const flipped = (a.statuses.size > 0 && b.statuses.size > 0 && differ(a.statuses, b.statuses)) || (a.negated !== b.negated && shared >= 2);
  if (extra === 0) return flipped && sameKinds;
  if (flipped && b.cue && extra <= 2 && (restA.length === 0 || restB.length === 0)) return true;

  // A name in the same slot. Whether the slot holds one name or several is knowledge of the world, not of the words
  // ("our accountant is", "her brother is"), so the agent judges. Everything left over on both
  // sides must be a name, so "recorded in Cardiff" and "edited in Leeds" stay apart.
  if (restA.length === 0 || restB.length === 0 || extra > 4) return false;
  const nameAt = (x: Analysis, w: string): boolean => x.proper.has(w) || w === x.first;
  if (!restA.every((w) => nameAt(a, w)) || !restB.every((w) => nameAt(b, w))) return false;
  const inFront = (x: Analysis, rest: string[]): number => rest.filter((w) => x.content.get(w) === "subject").length;
  const front = inFront(a, restA) + inFront(b, restB);
  // Another holder of the same thing. When the thing differs as well, they are two facts.
  if (front > 0) return front === extra && a.role && b.role && shared >= 2;
  return oneAtATime && (shared >= 2 || b.cue);
}

/** -1 when `a` is older than `b`, 1 when newer, 0 when their dates cannot tell. */
export function compareAge(a: UpdateLine & { line?: number }, b: UpdateLine & { line?: number }): number {
  const da = dateOf(a);
  const db = dateOf(b);
  if (da === db) return 0;
  if (da && db) return da < db ? -1 : 1;
  // One line has no date. In the same file the dated line counts as newer only when it stands below the other.
  if (a.path !== b.path || a.line === undefined || b.line === undefined) return 0;
  if (!da) return a.line < b.line ? -1 : 0;
  return b.line < a.line ? 1 : 0;
}

const isHistory = (l: UpdateLine): boolean => l.section?.trim().toLowerCase() === "history";

/** The newest of these lines, which all have the key and file of `doc`, if one is newer and gives another value. */
export function newestSameKey(doc: RetrievalDoc, lines: Iterable<RetrievalDoc>): RetrievalDoc | undefined {
  let at = doc;
  if (doc.fileLevel || isHistory(doc)) return undefined;
  // Each step goes to a strictly newer line; the bound is a guard against mixed undated lines.
  for (let hops = 0; hops < 50; hops++) {
    let next: RetrievalDoc | undefined;
    for (const d of lines) {
      if (isHistory(d) || compareAge(at, d) >= 0 || (at.tag === "stated" && d.tag === "inferred") || gradeUpdate(at, d) !== "same_key") continue;
      if (!next || compareAge(next, d) < 0) next = d;
    }
    if (!next) break;
    at = next;
  }
  return at === doc ? undefined : at;
}

export interface FoundUpdates {
  /** Ids of docs that share a topic key with a newer doc of the same file, with the newest such doc. */
  sameKey: Map<string, RetrievalDoc>;
  /** Ids of docs that a newer one may replace, or may be true beside, with the newest such doc. */
  newer: Map<string, RetrievalDoc>;
  /** The same pairs from the other side: ids of the newer docs, with the older docs that name them, newest first. */
  older: Map<string, RetrievalDoc[]>;
}

/**
 * Finds the pairs in `docs`. Chains end at the newest line, and a doc in `sameKey` is in no other map and is never named
 * by one. File-level docs and lines under a History heading are left out, and an agent's [inferred] line never casts
 * doubt on something the user [stated].
 */
export function findUpdates(docs: readonly RetrievalDoc[]): FoundUpdates {
  const lines = docs.filter((d) => !d.fileLevel && !isHistory(d));
  // Only lines with one key or a shared subject word can match, so compare within each key's and each word's list.
  const byTopic = new Map<string, number[]>();
  const sameKey = new Map<string, RetrievalDoc>();
  const newerOf = new Map<string, RetrievalDoc>();
  lines.forEach((d, i) => {
    const tried = new Set<number>();
    const topics = d.text.length <= MAX_CHARS ? [...analysisOf(d).content.keys()] : [];
    if (d.key) topics.push(`key:${d.key}`);
    for (const topic of topics) {
      const list = byTopic.get(topic);
      if (!list) {
        byTopic.set(topic, [i]);
        continue;
      }
      for (const j of list) {
        if (tried.has(j)) continue;
        tried.add(j);
        const other = lines[j]!;
        const age = compareAge(d, other);
        if (age === 0) continue;
        const [older, newer] = age < 0 ? [d, other] : [other, d];
        if (older.tag === "stated" && newer.tag === "inferred") continue;
        const grade = gradeUpdate(older, newer);
        if (!grade) continue;
        const found = grade === "same_key" ? sameKey : newerOf;
        const have = found.get(older.id);
        if (!have || compareAge(have, newer) < 0) found.set(older.id, newer);
      }
      list.push(i);
    }
  });
  const newestOf = (doc: RetrievalDoc): RetrievalDoc => {
    // Each step goes to a strictly newer line, so this ends; the bound is a guard against mixed undated lines.
    let to = doc;
    for (let n = 0; n < lines.length && sameKey.has(to.id); n++) to = sameKey.get(to.id)!;
    return to;
  };
  for (const [id, to] of sameKey) sameKey.set(id, newestOf(to));
  const olderOf = new Map<string, RetrievalDoc[]>();
  for (const d of lines) {
    const found = newerOf.get(d.id);
    if (!found) continue;
    if (sameKey.has(d.id)) {
      newerOf.delete(d.id);
      continue;
    }
    const to = newestOf(found);
    newerOf.set(d.id, to);
    const list = olderOf.get(to.id);
    if (list) list.push(d);
    else olderOf.set(to.id, [d]);
  }
  for (const list of olderOf.values()) list.sort((a, b) => compareAge(b, a));
  return { sameKey, newer: newerOf, older: olderOf };
}
