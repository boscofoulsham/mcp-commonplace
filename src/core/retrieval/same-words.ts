// The proof behind the "new_value" grade: two lines that are the same text, word for word, except for one value.
//
// It works on the raw text and drops nothing: every word and every other character of both lines is compared, small
// words included ("to work" and "from work", "costs 29 pounds" and "costs 12 pounds to make"). The differences it
// accepts are the few listed here, so a word or a sign that nobody thought of makes the proof fail. Failing is
// harmless: the pair is then at most a "check" for the calling agent. Keep it that way: a word may be added to a list
// here only if two lines that differ by it can never both be true.

const words = (s: string): string[] => s.split(" ");

export const MONTHS = new Map(
  words("january february march april may june july august september october november december").flatMap((m, i) => [
    [m, i + 1] as const,
    [m.slice(0, 3), i + 1] as const,
  ]),
);
export const NUMBER_WORDS = new Map(words("zero one two three four five six seven eight nine ten eleven twelve").map((w, i) => [w, i]));

export function amount(raw: string): string {
  const m = /([\d,]*\.?\d+)\s?(k|m|bn)?/i.exec(raw);
  if (!m) return raw;
  const scale = { k: 1e3, m: 1e6, bn: 1e9 }[(m[2] ?? "").toLowerCase()] ?? 1;
  return String(Math.round(Number(m[1]!.replace(/,/g, "")) * scale * 100) / 100);
}

export function clock(raw: string): string {
  const m = /^(\d{1,2})(?:[:.](\d{2}))?\s?(am|pm)?$/i.exec(raw);
  if (!m) return raw;
  const half = (m[3] ?? "").toLowerCase();
  const h = (Number(m[1]) % (half ? 12 : 24)) + (half === "pm" ? 12 : 0);
  return `${h}:${m[2] ?? "00"}`;
}

/** A word or a sign exactly as written, or a value. */
interface Item {
  text: string;
  /** Kind of value: money, percent, day, time, duration or count. */
  kind?: string;
  value?: string;
}

const NUM = String.raw`(?:\d[\d,]*(?:\.\d+)?|${[...NUMBER_WORDS.keys()].join("|")})`;
const MONTH = `(?:${[...MONTHS.keys()].join("|")})`;
const END = String.raw`(?![\p{L}\p{N}])`;
/** Tried in this order at each word. Ordinals ("the 3rd floor") and numbers inside a name ("2fa") stay plain words. */
const VALUES: [kind: string, re: RegExp][] = (
  [
    ["money", String.raw`[£$€]\s?\d[\d,]*(?:\.\d+)?\s?(?:k|m|bn)?${END}|${NUM}(?:k|m|bn)? (?:pounds?|gbp|dollars?|euros?|pence)${END}`],
    ["percent", String.raw`${NUM}\s?%|${NUM} (?:percent|per cent|pc)${END}`],
    ["day", String.raw`\d{4}-\d{2}-\d{2}${END}|\d{1,2}(?:st|nd|rd|th)? ${MONTH}${END}(?: 20\d\d${END})?|${MONTH} \d{1,2}(?:st|nd|rd|th)?${END}|(?:mon|tues|wednes|thurs|fri|satur|sun)days?${END}|20\d\d${END}`],
    ["time", String.raw`\d{1,2}[:.]\d{2}\s?(?:am|pm)${END}|\d{1,2}:\d{2}${END}|\d{1,2}\s?(?:am|pm)${END}`],
    ["duration", String.raw`${NUM} (?:second|minute|hour|day|week|month|year)s?${END}`],
    ["count", String.raw`${NUM}(?:k|m|bn)?${END}`],
  ] as const
).map(([kind, re]) => [kind, new RegExp(re, "iuy")]);
const WORD = /[\p{L}\p{M}\p{N}_]+(?:['’]\p{L}+)?|\S/uy;

const number = (raw: string): string => {
  const n = NUMBER_WORDS.get(/^\p{L}*/u.exec(raw)![0].toLowerCase());
  return n === undefined ? amount(raw) : String(n);
};

function valueItem(kind: string, text: string): Item {
  const low = text.toLowerCase();
  if (kind === "money") {
    const currency = /£|pound|gbp/.test(low) ? "gbp" : /€|euro/.test(low) ? "eur" : /pence/.test(low) ? "pence" : "usd";
    return { text, kind: `money ${currency}`, value: number(low) };
  }
  if (kind === "time") return { text, kind, value: clock(low) };
  if (kind === "day") return { text, kind, value: low };
  if (kind === "duration") return { text, kind, value: `${number(low)} ${/\p{L}+$/u.exec(low)![0].replace(/s$/, "")}` };
  return { text, kind, value: number(low) };
}

function itemsOf(line: string): Item[] {
  const text = line.trim().replace(/[.!]+$/, "");
  const out: Item[] = [];
  for (let at = 0; at < text.length; ) {
    if (/\s/.test(text[at]!)) {
      at++;
      continue;
    }
    let item: Item | undefined;
    if (/[\p{L}\p{N}£$€]/u.test(text[at]!)) {
      for (const [kind, re] of VALUES) {
        re.lastIndex = at;
        const m = re.exec(text);
        // "Only 3 may be away" holds no date: a month is written with a capital.
        if (!m || (kind === "day" && /\p{L}/u.test(m[0]) && !/\p{Lu}/u.test(m[0]))) continue;
        item = valueItem(kind, m[0]);
        break;
      }
    }
    if (!item) {
      WORD.lastIndex = at;
      item = { text: WORD.exec(text)?.[0].replace("’", "'") ?? text[at]! };
    }
    out.push(item);
    at += item.text.length;
  }
  return out;
}

const plain = (item: Item | undefined): string => (item && item.kind === undefined ? item.text.toLowerCase() : "");

/** Drops "now" and "currently", which only date the statement, and a "The" in front. Nothing else. */
function bare(items: Item[]): Item[] {
  const out = items.filter((i) => !/^(?:now|currently)$/.test(plain(i)));
  if (plain(out[0]) === "the") out.shift();
  // Only the first word may owe its capital to the sentence.
  if (out[0] && out[0].kind === undefined) out[0] = { text: out[0].text.toLowerCase() };
  return out;
}

const same = (a: Item | undefined, b: Item | undefined): boolean => a !== undefined && b !== undefined && (a.kind === undefined ? b.kind === undefined && a.text === b.text : a.kind === b.kind && a.value === b.value);
const sameAll = (a: Item[], b: Item[]): boolean => a.length === b.length && a.every((x, i) => same(x, b[i]));

/** Used with or without "was" ("was raised to", "moved to"). */
const CHANGED = "raised|increased|cut|reduced|lowered|dropped|extended|moved|changed|pushed|slipped";
const WENT = "rose|went up|went down";
/**
 * What must stand right before the value: a verb that gives a thing one value at a time. After "pays", "gets" or
 * "includes" there may be several, and "the 40 litre bag" or "bus 12" names a thing.
 */
const STATES = new RegExp(
  String.raw`(?:^| )(?:is|are|will be|costs?|weighs?|measures?|lasts?|takes?|has|have|holds?|works?|earns?|opens?|closes?|starts?|ends?|expires?|turns? (?:on|off)|(?:${CHANGED}|${WENT}) to)(?: (?:at|on|in|for|after|about|around|only|under|over|up to|at least|at most))?$`,
);
/** In front of the value, words that do not say which one is meant ("one of the lamps", "it"): the next line may be about another. */
const VAGUE = /(?:^| )(?:an?|one|some|any|another|it|its|this|that|these|those|he|she|they|his|her|their)(?: |$)/;
const NO_SUBJECT = /^(?:is|are|will|costs?|weighs?|measures?|lasts?|takes?|has|have|holds?|works?|earns?|opens?|closes?|starts?|ends?|expires?|turns?|no|not|can|must)$/;
/** Words that rule each other out when they stand after the same "is". */
const OPPOSITES: [ReadonlySet<string>, ReadonlySet<string>][] = (
  [
    ["open vacant", "closed filled"],
    ["live active running available", "paused suspended stopped cancelled canceled retired discontinued ended"],
    ["pending awaiting unconfirmed", "approved signed confirmed agreed rejected declined refused"],
    ["approved confirmed agreed", "rejected declined refused cancelled canceled"],
    ["planned upcoming", "live launched cancelled canceled"],
    ["broken unresolved", "fixed resolved"],
  ] as const
).map(([a, b]) => [new Set(words(a)), new Set(words(b))]);
const opposite = (x: string, y: string): boolean => OPPOSITES.some(([a, b]) => (a.has(x) && b.has(y)) || (b.has(x) && a.has(y)));

const text = (items: Item[]): string => items.map((i) => (i.kind === undefined ? i.text.toLowerCase() : `#${i.kind}:${i.value}`)).join(" ");
const vague = (items: Item[]): boolean => VAGUE.test(items.map((i) => i.text.toLowerCase()).join(" "));

/**
 * Whether `no` is `yes` with "no longer" added, or "not" after a verb it turns round. "Allowed not to smoke" is something
 * else than "allowed to smoke", and both can be true.
 */
function denies(no: Item[], yes: Item[]): boolean {
  const n = no.length - yes.length;
  if (n !== 1 && n !== 2) return false;
  const at = no.findIndex((x, i) => !same(x, yes[i]));
  const added = text(no.slice(at, at + n));
  const turns = added === "no longer" || (added === "not" && /^(?:is|are|can|will|must|may)$/.test(plain(no[at - 1])));
  return turns && !vague(no.slice(0, at)) && sameAll(no.slice(at + n), yes.slice(at));
}

const CHANGED_END = new RegExp(String.raw`^(.*?\S) (?:(?:(?:was|were|is|are|has been|have been) )?(?:${CHANGED})|${WENT})$`);
const WE_CHANGED = new RegExp(String.raw`^we (?:have )?(?:${CHANGED}) (?:the )?(.+)$`);

/** "The rent is 900" with "the rent went up to 950", or "we raised the rent from 900 to 950". */
function toldChange(a: Item[], b: Item[]): boolean {
  const to = b.findIndex((x, i) => plain(x) === "to" && b[i + 1]?.kind !== undefined);
  if (to < 1) return false;
  const value = b[to + 1]!;
  const from = plain(b[to - 2]) === "from" && b[to - 1]!.kind !== undefined ? b[to - 1] : undefined;
  const head = text(b.slice(0, from ? to - 2 : to));
  const subject = (WE_CHANGED.exec(head) ?? CHANGED_END.exec(head))?.[1];
  const rest = b.slice(to + 2);
  const at = a.length - rest.length - 1;
  const old = a[at];
  if (subject === undefined || !old || !sameAll(a.slice(at + 1), rest)) return false;
  // "From 900 to 950 pounds": the old value may leave its unit to the new one.
  if (from && (from.value !== old.value || (from.kind !== old.kind && from.kind !== "count"))) return false;
  const before = text(a.slice(0, at));
  const link = /^(?:day|time)$/.test(old.kind ?? "") ? /^(?:is|are)(?: (?:at|on|in))?$/ : /^(?:is|are)$/;
  return old.kind === value.kind && old.value !== value.value && !vague(a.slice(0, at)) && before.startsWith(`${subject} `) && link.test(before.slice(subject.length + 1));
}

/**
 * Whether `newer` is `older` word for word with one value, one yes or no, or one status changed. `ownFile` says that the
 * file is about one person or project, so a line without a subject ("Works four days a week") is about them.
 */
export function onlyValueChanged(older: string, newer: string, ownFile: boolean): boolean {
  const rawB = itemsOf(newer);
  const [a, b] = [bare(itemsOf(older)), bare(rawB)];
  if (NO_SUBJECT.test(plain(a[0])) && !ownFile) return false;
  if (denies(a, b) || denies(b, a) || toldChange(a, b)) return true;

  if (a.length !== b.length) return false;
  const at = a.findIndex((x, i) => !same(x, b[i]));
  if (at < 1 || vague(a.slice(0, at)) || !sameAll(a.slice(at + 1), b.slice(at + 1))) return false;
  const [x, y] = [a[at]!, b[at]!];
  const before = text(a.slice(0, at));
  if (x.kind === undefined || y.kind === undefined) return /(?:^| )(?:is|are)$/.test(before) && opposite(plain(x), plain(y));
  if (x.kind !== y.kind || !STATES.test(before)) return false;
  // Another day may be the next fire drill and another time the next bus. A day needs a word that says it moved, a time
  // at least a "now".
  if (x.kind === "day") return / to$/.test(before);
  if (x.kind === "time") return / to$/.test(before) || rawB.some((i) => /^(?:now|currently)$/.test(plain(i)));
  return true;
}
