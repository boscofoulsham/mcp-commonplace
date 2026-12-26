// Reading the task: which words carry meaning, what they usually go with, and which files they name.
import { phraseOf } from "../retrieval/index.ts";
import { stem, tokenise } from "../search.ts";

/** Words that say "do something for me" rather than what about. English only; other languages pass through whole. */
const FILLER = new Set(
  (
    "please can could would should will shall may might must need needs want wants help get got give make making let us let's just some something thing things stuff " +
    "sort out up ready prepare next last new now today tomorrow tonight yesterday week month about into over more any all if then so also after before again there here them they he she him her his " +
    "take look find tell show check see know go going do doing done work working task start starts everything anything who's whats quick quickly asap soon hi hello thanks thank not no but one people person someone thing way"
  )
    .split(/[^a-z]+/)
    .map(stem),
);

/**
 * Everyday associations, so a vague task still reaches the right files: "sort a trip" should find the
 * hotel cap. A word from the first list brings in the words of the second at a low weight. Small on
 * purpose: it only breaks silence, and the calling agent's own `also` phrasings do this better.
 */
const ASSOCIATIONS: readonly (readonly [string, string])[] = [
  ["copy text article blog wording listing page newsletter announcement press post caption script", "copy tone voice wording claims brand"],
  ["email reply message letter update memo summary report", "email summary update"],
  ["email reply message letter card draft write post invite invitation greeting birthday announcement newsletter", "write writing writes voice letters messages"],
  ["trip travel flight hotel train visit journey fly conference", "travel hotel flight train expenses"],
  ["starter joiner hire recruit newcomer onboard onboarding induction", "hire joined onboarding laptop leave office probation accounts"],
  ["outage down incident broken alert urgent crash emergency", "incident on-call rota escalation outage response"],
  ["bug fix code deploy build implement refactor feature patch debug migrate", "tests pull request stack review release"],
  ["cash money finance finances afford runway burn revenue profit", "revenue burn runway budget cost"],
  ["price pricing cost charge discount plan", "price costs plan"],
  ["buy purchase order expense claim invoice receipt", "expenses approval receipt budget"],
  ["launch release ship rollout", "launch release date rollout freeze"],
  ["meeting", "meeting agenda"],
  ["holiday leave vacation absence sick", "leave days off"],
  ["investor board raise fundraise funding pitch deck", "investor board raise runway revenue"],
  ["customer ticket complaint refund support", "support refund ticket response"],
  ["contract legal privacy gdpr compliance policy", "legal data policy claims"],
  ["hire interview candidate offer role vacancy", "roles interview offer salary"],
  ["competitor rival market positioning", "competitor price positioning"],
];

const ASSOCIATION_MAP: ReadonlyMap<string, readonly string[]> = (() => {
  const out = new Map<string, string[]>();
  for (const [from, to] of ASSOCIATIONS) {
    for (const w of tokenise(from)) out.set(w, [...(out.get(w) ?? []), ...to.split(" ")]);
  }
  return out;
})();

export interface TaskQuery {
  text: string;
  /** How far a match for this query counts, 0 to 1. */
  weight: number;
  /** Also search by meaning when the server can. Each one costs a model call, so only the main phrasings. */
  semantic: boolean;
  /** Which phrasing it is: 0 the task, then each `also`, then the repo and the project. None for a part, or for associated words. */
  phrase?: number;
}

/** A long task is cut to this for the main query: embedders read about 500 words and more words only blur BM25. */
const MAX_QUERY_CHARS = 1500;
/** What a log is called besides what it is about. "Kiln build progress 2026" is about the kiln build. */
const LOG_WORDS = new Set("log logs logbook worklog changelog progress status notes note journal diary history update updates january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec".split(" ").map(stem));
/** Words that ask for more of something, and say nothing about what. */
const RESUME = new Set("continue resume carry pick stop left open happen happened update status progress".split(" ").map(stem));

/** What a name is about: its stemmed words without the ones above and without numbers. */
export function subjectOf(name: string): string[] {
  return [...new Set(tokenise(name))].filter((t) => !LOG_WORDS.has(t) && !/^\d+$/.test(t));
}

/** The words of a text that say what it is about besides `known`. */
export function otherWords(text: Set<string>, known: string[]): string[] {
  return [...text].filter((t) => !FILLER.has(t) && !RESUME.has(t) && !known.includes(t));
}

const MAX_PARTS = 6;
const MAX_FOCUS_TERMS = 24;

/** Everyday phrases whose words say little one by one. */
const PHRASES: readonly (readonly [RegExp, string])[] = [
  [/\bnew (?:starter|hire|joiner|recruit|colleague|employee|team member|engineer|designer|developer|manager|person)s?\b|\bfirst day\b|\bday one\b/i, "starter"],
  [/\bon[- ]?call\b|\b(?:is|are|went|goes|gone) (?:down|offline)\b|\bnot working\b/i, "outage"],
  [/\bcatch[- ]?up\b|\bone[- ]to[- ]one\b|\b(?:call|meeting) with\b/i, "meeting"],
];

/** Scripts written without spaces: words cannot be split on punctuation, so names are found as substrings. */
export const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

export function meaningful(text: string): string[] {
  return tokenise(text).filter((t) => !FILLER.has(t));
}

function clip(text: string): string {
  if (text.length <= MAX_QUERY_CHARS) return text;
  const cut = text.slice(0, MAX_QUERY_CHARS);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), MAX_QUERY_CHARS / 2));
}

/** The words of a phrasing that matter, in order, without repeats; for a long text, its rarest known words. */
function focus(text: string, idf: (t: string) => number): string {
  const terms = [...new Set(meaningful(text))];
  if (terms.length <= MAX_FOCUS_TERMS) {
    const keep = new Set(terms);
    const words = text.split(/[^\p{L}\p{N}'’-]+/u).filter((w) => tokenise(w).some((t) => keep.has(t)));
    return words.join(" ");
  }
  return terms
    .map((t, i) => ({ t, i, w: idf(t) }))
    .filter((x) => x.w > 0)
    .sort((a, b) => b.w - a.w || a.i - b.i)
    .slice(0, MAX_FOCUS_TERMS)
    .map((x) => x.t)
    .join(" ");
}

/**
 * The searches to run for a task, best first and without repeats: its meaningful words, the whole
 * text, the caller's other phrasings, its separate parts, and associated words. `idf` is 0 for a
 * word memory does not contain.
 */
export function taskQueries(task: string, also: string[], hints: string[], idf: (t: string) => number): TaskQuery[] {
  const out: TaskQuery[] = [];
  const seen = new Map<string, TaskQuery>();
  const add = (text: string, weight: number, semantic = false, phrase?: number): void => {
    const t = text.trim();
    const key = phraseOf(t);
    if (!key) return;
    const have = seen.get(key);
    if (have) {
      // The meaningful words of a short task are the whole task, which is searched by meaning too.
      have.semantic ||= semantic;
      return;
    }
    const q: TaskQuery = { text: t, weight, semantic, ...(phrase === undefined ? {} : { phrase }) };
    seen.set(key, q);
    out.push(q);
  };
  add(clip(focus(task, idf)), 1, false, 0);
  add(clip(task), 0.85, true, 0);
  also.forEach((a, i) => add(clip(a), 0.9, true, i + 1));
  hints.forEach((h, i) => add(h, 0.7, false, also.length + i + 1));

  const mass = (p: string): number => [...new Set(meaningful(p))].reduce((n, t) => n + idf(t), 0);
  const parts = task
    .split(/[\n.;!?,:()]+|\s(?:and|then|for|about|with|und|et|y)\s/iu)
    .map((p) => p.trim())
    .map((p, i) => ({ p: focus(p, idf), i, m: mass(p) }))
    .filter((x) => x.p && x.m > 0)
    .sort((a, b) => b.m - a.m || a.i - b.i)
    .slice(0, MAX_PARTS);
  if (parts.length > 1) for (const { p } of parts) add(clip(p), 0.7);

  const near = new Set<string>();
  const said = [clip(task), ...also].join(" \n ");
  const phrases = PHRASES.filter(([re]) => re.test(said)).flatMap(([, word]) => tokenise(word));
  for (const t of new Set([...tokenise(clip(task)), ...also.flatMap(tokenise), ...phrases])) for (const w of ASSOCIATION_MAP.get(t) ?? []) near.add(w);
  if (near.size > 0) add([...near].join(" "), 0.6);
  return out;
}

/** A name or alias of a file, ready for matching. */
export interface NamePhrase {
  raw: string;
  phrase: string;
  /** Stemmed words when none were dropped as stop words, else null (then only the exact phrase matches). */
  stems: string[] | null;
  /** Initials and very short names match only as written: "SO" and "IS" are people here, "so" and "is" are not. */
  exactCase: boolean;
  /** An everyday word rather than a proper name or a phrase ("finance", "the app"): a weaker hint. */
  common: boolean;
}

export function namePhrase(raw: string): NamePhrase | null {
  const phrase = phraseOf(raw);
  if (!phrase) return null;
  const words = phrase.split(" ");
  const stems = tokenise(phrase);
  const letters = raw.trim();
  if (stems.length > 0 && stems.every((t) => FILLER.has(t))) return null;
  return {
    raw: letters,
    phrase,
    stems: stems.length === words.length ? stems : null,
    exactCase: stems.length === 0 || (letters.length <= 3 && letters === letters.toUpperCase() && /\p{L}/u.test(letters) && !/\d/.test(letters)),
    common: stems.length < 2 && !/[\p{Lu}\d]/u.test(letters) && !UNSPACED.test(letters),
  };
}

/** A text prepared once for many name checks. */
export interface NameHaystack {
  raw: string;
  phrase: string;
  stems: string;
}

export function haystack(text: string): NameHaystack {
  return { raw: text, phrase: ` ${phraseOf(text)} `, stems: ` ${tokenise(text).join(" ")} ` };
}

function wordAt(raw: string, needle: string): boolean {
  for (let i = raw.indexOf(needle); i !== -1; i = raw.indexOf(needle, i + 1)) {
    const before = raw[i - 1] ?? " ";
    const after = raw[i + needle.length] ?? " ";
    if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) return true;
  }
  return false;
}

/** Whether a task names the file: the phrase as whole words, or the same words in another form ("investor", "investors"). */
export function namedIn(h: NameHaystack, n: NamePhrase): boolean {
  if (n.exactCase) return wordAt(h.raw, n.raw);
  if (h.phrase.includes(` ${n.phrase} `)) return true;
  if (n.stems && h.stems.includes(` ${n.stems.join(" ")} `)) return true;
  return UNSPACED.test(n.raw) && h.raw.includes(n.raw);
}

/** Stricter, for hops out of a stored fact: a proper name, written as one. "Support" the file must not match "support". */
export function properNameIn(raw: string, n: NamePhrase): boolean {
  if (n.raw.length < 3 || !/\p{Lu}/u.test(n.raw)) return UNSPACED.test(n.raw) && n.raw.length >= 2 && raw.includes(n.raw);
  return wordAt(raw, n.raw);
}

/**
 * A line that tells agents what they must or must not do, going by common wordings. It only decides
 * what is shown first. No word list can know every way to state a rule, so nothing may be dropped
 * because this says no: index.ts names every line of the guidance files it does not show.
 * Memory is written in the third person, so any name can be the one to ask.
 */
const RULE =
  /\b(?:never|always|must|mustn'?t|do not|don'?t|cannot|can'?t|avoid|refuse|stop|make sure|check with|may not|not allowed|forbidden|only (?:if|when|after|with)|(?:ask|check|confirm|clear)(?: \S+){0,4} (?:before|first)|(?:approval|sign-off|go-ahead|say-so|permission) (?:before|from|for)|(?:does not|doesn'?t) want|forbids?|nobody|no one|without (?:asking|approval|permission|my|his|her|their)|unless|no longer|required?|has to|have to|under no|should(?:n'?t)?|every)\b|^no\s|, not\b|\b(?:jamais|toujours|nunca|siempre|niemals|nie|immer|muss|darf nicht|mai|sempre)\b|(?:絶対|必ず|禁止|不要|必须|务必|从不)/iu;

/** Answers for stored lines, which every brief asks about again. Emptied when full, so it stays small. */
const ruleAnswers = new Map<string, boolean>();
const MAX_RULE_ANSWERS = 20_000;

export function isRule(text: string): boolean {
  let rule = ruleAnswers.get(text);
  if (rule === undefined) {
    // Phones and chat apps write don’t with a curly apostrophe.
    rule = RULE.test(text.replace(/[‘’ʼ]/g, "'"));
    if (ruleAnswers.size >= MAX_RULE_ANSWERS) ruleAnswers.clear();
    ruleAnswers.set(text, rule);
  }
  return rule;
}

/** A rule kept outside preferences that is addressed to agents. */
const FOR_AGENTS = /\b(?:[Aa]gents?|[Aa]ssistants?|[Cc]hatbots?|AI (?:tools?|assistants?|agents?))\b/;

export function isAgentRule(text: string): boolean {
  return FOR_AGENTS.test(text) && isRule(text);
}

/** The name of a repository, however it was given: "app" for x/app, x/app/, https://github.com/x/app.git and git@github.com:x/app.git. */
export function repoName(repo: string): string {
  return repo.trim().replace(/(?:\.git|\/)+$/i, "").split(/[/:]/).pop()!;
}
