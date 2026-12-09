// Text helpers for the deterministic extractor (DESIGN 7.11): sentence and clause splitting,
// minimal cleaning of a span into a stored fact, and token signatures for in-note dedupe and for
// matching a summary bullet to the transcript turn it came from.
// Runtime-agnostic: no Node or Workers imports.

/** Function words and conversational filler that say nothing about which fact a span states. */
const STOP = new Set(
  (
    "a an the and or but if then than so as at by for from in into of on onto to up with without within about above across " +
    "after again against all also am any are aren't be been before being below between both can can't did didn't do does " +
    "doesn't doing don't down during each few further had has hasn't have haven't having he her here hers herself him " +
    "himself his how i i'm i'll i've i'd is isn't it it's its itself just let's me more most my myself no nor not now off " +
    "once only other our ours ourselves out over own same she should so some still such that that's their theirs them " +
    "themselves there these they they're this those through too under until very was wasn't we we're we've we'd we'll were " +
    "weren't what when where which while who whom why will won't would wouldn't you you're your yours yeah yes okay ok " +
    "right well really actually basically sure great thanks thank hi hello hey oh ah um uh erm per via"
  ).split(" ")
);

const MONTHS =
  "january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec";
const WEEKDAYS = "monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun";
/** Holidays name a date, not an organisation or a person. */
const HOLIDAYS = "christmas easter";
const DATE_WORDS = new Set(`${MONTHS} ${WEEKDAYS} ${HOLIDAYS}`.split(" "));

/** Number words count as key tokens ("three more showrooms"); "one" is left out because it is mostly a pronoun. */
export const NUMBER_WORDS = new Set(
  "two three four five six seven eight nine ten eleven twelve fifteen twenty thirty forty fifty hundred thousand million billion half dozen".split(
    " "
  )
);

const TOKEN_RE = /[£$€]?\d+(?:[.,]\d+)*%?|[A-Za-z][A-Za-z'’-]*/g;

/** Abbreviations whose full stop does not end a sentence. */
const ABBREVIATION_END = /(?:\be\.g|\bi\.e|\betc|\bvs|\bapprox|\bDr|\bMr|\bMrs|\bMs|\bSt|\bNo)\.$/;

/** Splits a paragraph or transcript turn into sentences, keeping each one verbatim (trimmed). */
export function splitSentences(text: string): string[] {
  const pieces = text.trim().split(/(?<=[.!?])\s+(?=["'“‘(]?[A-Z0-9£$€])/);
  const out: string[] = [];
  for (const piece of pieces) {
    const prev = out[out.length - 1];
    if (prev !== undefined && ABBREVIATION_END.test(prev)) out[out.length - 1] = `${prev} ${piece}`;
    else if (piece.trim()) out.push(piece.trim());
  }
  return out;
}

/**
 * A sentence that only makes sense with the one before it: it opens with a pronoun ("This was the
 * top cause of ..."), with a share of something just named ("Most were on the oldest supported
 * phones"), or has a decision whose only object is "that" or "it" ("We decided that last week with Ruth").
 */
const POINTS_BACK =
  /^(?:it|this|that|these|those|they)\b(?!['’]s (?:fine|great|good|right|ok|okay)\b)|^(?:most|many|some|all|none|few|several|both|half)\s+(?:of them\b|(?:were|was|are|is|had|have|came|went)\b)|^(?:we|they|i|he|she)\s+(?:decided|agreed|approved|confirmed|settled|signed off)\s+(?:on\s+)?(?:that|it|this)(?=\s*[.!]?$|\s+(?:last|this|yesterday|earlier|already|together|with|on|in|at)\b)/i;

/**
 * Joins a sentence that opens by pointing back ("It will run for three weeks from 11 January", "This
 * was the top cause of restore tickets") to the sentence before it, when `standsAsStatement` says
 * the joined sentence states something on its own: a pronoun cannot stand alone as a stored fact,
 * so the two are one fact. The first sentence of a list has nothing to point back at and stays as it is.
 */
export function joinPointingBack(sentences: readonly string[], standsAsStatement: (s: string) => boolean): string[] {
  const out: string[] = [];
  for (const s of sentences) {
    const prev = out[out.length - 1];
    if (prev !== undefined && POINTS_BACK.test(s) && standsAsStatement(s)) out[out.length - 1] = `${prev} ${s}`;
    else out.push(s);
  }
  return out;
}

/** Words that point back to the other half of a sentence, so that half cannot stand alone. */
const ANAPHORA = /\b(?:it|its|they|them|their|he|she|her|his|him|this|that|these|those|which)\b/i;
/** A half that starts like a subject: an article, a first-person or possessive word, a name or a number. */
const SUBJECT_START = /^(?:(?:the|a|an|our|my|we|i)\b|[A-Z0-9£$€])/;
const ANAPHORIC_START = /^(?:it|its|they|this|that|these|those|he|she|which|there)\b/i;

/**
 * Splits a sentence holding two facts joined by ";" or ", and" into its halves, but only when the
 * halves are independent: each has at least four words, the second starts like a subject, does not
 * point back at the first ("her team", "fine with it") and the two share no content word (halves
 * about the same thing, such as iOS and Android widgets, stay together as one fact).
 */
export function splitClauses(sentence: string): string[] {
  const parts = sentence.split(/(;\s+|,\s+and\s+)/);
  const out: string[] = [parts[0] ?? ""];
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const sep = parts[i] ?? "";
    const next = parts[i + 1] ?? "";
    const prev = out[out.length - 1] ?? "";
    if (independent(prev, next)) out.push(next);
    else out[out.length - 1] = `${prev}${sep}${next}`;
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

function independent(first: string, second: string): boolean {
  if (wordCount(first) < 4 || wordCount(second) < 4) return false;
  if (!SUBJECT_START.test(second) || ANAPHORIC_START.test(second) || ANAPHORA.test(second)) return false;
  const a = contentStems(first);
  for (const stem of contentStems(second)) if (a.has(stem)) return false;
  return true;
}

export function wordCount(text: string): number {
  return text.split(/\s+/).filter((w) => /[A-Za-z0-9£$€]/.test(w)).length;
}

const SPEAKER_LABEL = /^([A-Za-z][\w'’.-]*(?: [A-Za-z][\w'’.-]*){0,3})\s*:\s+/;
const FILLER =
  /^(?:so|yeah|yes|yep|well|ok|okay|right|basically|actually|also|and|anyway|um|uh|erm|great|sure|understood|honestly|oh|ah|just to confirm|to confirm|confirming)\b[\s,:-]*/i;
/** "(Sam)", "(per Sam)" or " - Sam" at the end of a bullet; group 1 or 2 is the name. */
const ATTRIBUTION_TAIL = /\s*(?:\((?:per\s+)?([A-Za-z][\w'’-]*(?: [A-Za-z][\w'’-]*){0,2})\)|\s-\s([A-Za-z][\w'’-]*(?: [A-Za-z][\w'’-]*)?))\s*[.;,!]*\s*$/;

/**
 * Rewrites a span minimally into a stored fact: drops a leading speaker label ("Me:", "Them:" or a
 * known name, so "Price: £5" keeps its label), filler words ("so", "yeah", "basically"), an
 * attribution tail naming a known person such as "(Sam)" (so "(UK)" stays), and trailing punctuation, then capitalises the first letter.
 * Never adds words; numbers and names stay verbatim.
 */
export function cleanFactText(span: string, speakers: ReadonlySet<string> = new Set()): string {
  let text = span.replace(/\s+/g, " ").trim();
  const label = SPEAKER_LABEL.exec(text)?.[1]?.toLowerCase();
  if (label !== undefined && (label === "me" || label === "them" || speakers.has(label))) {
    text = text.replace(SPEAKER_LABEL, "");
  }
  let before: string;
  do {
    before = text;
    text = text.replace(FILLER, "");
  } while (text !== before && text.length > 0);
  const tail = ATTRIBUTION_TAIL.exec(text);
  const tailName = (tail?.[1] ?? tail?.[2])?.toLowerCase();
  if (tailName !== undefined && speakers.has(tailName)) text = text.slice(0, tail?.index);
  text = text.replace(/[\s.;,:!]+$/, "");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Crude stem: lower case, no plural "s", first five letters ("activation", "activating" -> "activ"). */
export function stem(word: string): string {
  let w = word.toLowerCase().replace(/['’]s$/, "");
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  return w.slice(0, 5);
}

function contentStems(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(TOKEN_RE)) {
    const w = m[0].toLowerCase();
    if (/^[a-z]/.test(w) && w.length >= 3 && !STOP.has(w) && !DATE_WORDS.has(w)) out.add(stem(w));
  }
  return out;
}

/**
 * What a span is about. `keys` are the tokens that pin a fact down (numbers, amounts, dates, number
 * words and proper nouns); `content` holds the stems of the other meaningful words.
 */
export interface Signature {
  keys: Set<string>;
  /** The keys that are proper nouns: they say who or what a span is about, not which value it gives. */
  names: Set<string>;
  content: Set<string>;
}

export function signature(text: string, properNouns: ReadonlySet<string>): Signature {
  const keys = new Set<string>();
  const names = new Set<string>();
  const content = new Set<string>();
  for (const m of text.matchAll(TOKEN_RE)) {
    const raw = m[0];
    if (/^[£$€]?\d/.test(raw)) {
      keys.add(raw.replace(/[£$€%,]/g, ""));
      continue;
    }
    const w = raw.toLowerCase();
    if (DATE_WORDS.has(w) || NUMBER_WORDS.has(w)) keys.add(w);
    else if (/^[A-Z]/.test(raw) && properNouns.has(w)) {
      keys.add(w);
      names.add(w);
    } else if (w.length >= 3 && !STOP.has(w)) content.add(stem(w));
  }
  return { keys, names, content };
}

/** The values a span gives (numbers, amounts, percentages and number words), as signature keys; not names or month and day names. */
export function valueKeys(sig: Signature): string[] {
  return [...sig.keys].filter((k) => /\d/.test(k) || NUMBER_WORDS.has(k));
}

/** Number of content words that are not dates, numbers or function words. */
export function contentWordCount(text: string): number {
  return contentStems(text).size;
}

/**
 * True when `span` states nothing that `kept` does not: every key token of the span appears in the
 * kept fact (with at least two keys, or one key plus a shared content word), or, for a span with no
 * key tokens, at least 60 percent of its content words do. Names alone are not values: a span whose
 * keys are all names ("Partner codes unlock Premium only; they do not include Sleep Coach") must
 * also share most of its words, or every fact about Sleep Coach would cover every other.
 */
export function coveredBy(span: Signature, kept: Signature): boolean {
  for (const k of span.keys) if (!kept.keys.has(k)) return false;
  const valueKeys = span.keys.size - span.names.size;
  if (valueKeys >= 2 || (valueKeys === 1 && span.keys.size >= 2)) return true;
  if (valueKeys === 1) {
    for (const c of span.content) if (kept.content.has(c)) return true;
    return false;
  }
  if (span.content.size === 0) return false;
  let shared = 0;
  for (const c of span.content) if (kept.content.has(c)) shared++;
  return shared / span.content.size >= 0.6;
}

/** How strongly two spans talk about the same thing: shared keys count double. */
export function overlapScore(a: Signature, b: Signature): number {
  let score = 0;
  for (const k of a.keys) if (b.keys.has(k)) score += 2;
  for (const c of a.content) if (b.content.has(c)) score += 1;
  return score;
}

/**
 * Lower-cased words written with a capital somewhere other than the start of a sentence, plus the
 * given names: the note's proper nouns ("Scotland", "Premium", "Dev"). A capital at a sentence
 * start alone ("Busy!") does not make a word a name.
 */
export function collectProperNouns(texts: readonly string[], names: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const name of names) for (const m of name.matchAll(/[A-Za-z][A-Za-z'’-]*/g)) out.add(m[0].toLowerCase());
  for (const text of texts) {
    for (const sentence of splitSentences(text)) {
      let first = true;
      for (const m of sentence.matchAll(TOKEN_RE)) {
        const raw = m[0];
        if (!first && /^[A-Z]/.test(raw) && !STOP.has(raw.toLowerCase())) out.add(raw.toLowerCase());
        first = false;
      }
    }
  }
  return out;
}

/** Words at the end of a release note's title that name the document, not the release. */
const RELEASE_TITLE_TAIL = /[\s:,-]*(?:release notes?|changelog|change log|what['’]s new|update notes?)\s*$/i;
const VERSION = /(?<![\w.])v?\d+(?:\.\d+)+(?![\w.])|(?<![\w.])v\d+(?![\w.])/i;

/**
 * The release a release note is about, from its title: "Snoozly 2.3 release notes" gives the topic
 * "Snoozly 2.3" and the version "2.3". Undefined when the title names no version, because then
 * there is nothing that ties an item to one release.
 */
export function releaseTopic(title: string): { topic: string; version: string } | undefined {
  const named = title.replace(RELEASE_TITLE_TAIL, "").trim();
  const version = VERSION.exec(named)?.[0];
  if (!version) return undefined;
  // A tagline after a colon or an announcement ("Snoozly 1.9 is here: softer evenings") is not the
  // release's name; it is cut when the part before it still names the version.
  const head = named.split(/:\s|\s+(?:is here|is out|out now|has landed)\b/i)[0]!.trim();
  const topic = head.includes(version) ? head.replace(/^what['’]s new in\s+/i, "") : named;
  return { topic, version };
}

/** Words at the end of a heading that name the kind of section, not its subject ("App v2 status"). */
const GENERIC_HEADING_TAIL = /(?:\s+(?:status|update|updates|recap|notes|review|summary|sync|check-?in|overview|progress))+$/i;

/**
 * Prefixes a bullet with its heading's subject when the heading names something (a proper noun of
 * the note, or a token with a digit such as "v2") that the bullet itself does not mention:
 * "Launch is still 9 February 2027" under "App v2 status" becomes "App v2: Launch is still ...".
 * The added words come from the note, so nothing is invented; generic headings ("Recap",
 * "Commercials") add nothing.
 */
export function withHeadingTopic(text: string, heading: string, properNouns: ReadonlySet<string>): string {
  const named = [...heading.matchAll(/[A-Za-z0-9][\w.'’-]*/g)]
    .map((m) => m[0].replace(/\.+$/, ""))
    .filter((t) => /\d/.test(t) || (/^[A-Z]/.test(t) && properNouns.has(t.toLowerCase()) && !DATE_WORDS.has(t.toLowerCase())));
  if (named.length === 0) return text;
  const lower = text.toLowerCase();
  if (named.some((t) => new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(t.toLowerCase())}(?![a-z0-9])`).test(lower))) return text;
  const topic = heading.replace(GENERIC_HEADING_TAIL, "").trim();
  return `${topic}: ${text}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
