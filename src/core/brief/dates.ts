// Dates written inside a line. Two uses: the order of the lines of a log, and the mark "date passed" on a line
// whose dates were ahead when it was recorded and are all behind today. The mark needs every date in the line to be
// read for certain, so anything unclear ("every Tuesday from", "3/4", "in the spring of Q2") means no mark.

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\b\\.?";
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?";
const YEAR = "(?:,?\\s+(20\\d{2}))?";
/** "14 to 16", "14-16": the last day counts. */
const UP_TO = `(?:${DAY}\\s*(?:-|\\u2013|to|and|&|until)\\s*)?`;

const LEAD_ISO = /^.{0,50}?\b(20\d{2}-\d{2}-\d{2})(?:[T ,]+~?(\d{2}:\d{2}))?/;
const LEAD_DAY = new RegExp(`^\\W{0,3}(?:as of )?${DAY}\\s+${MONTH}\\s+(20\\d{2})(?:[ ,]+(?:at )?~?(\\d{1,2}:\\d{2}))?`, "i");
const LEAD_MONTH = new RegExp(`^\\W{0,3}(?:as of )?(?:early |mid |late )?${MONTH}\\s+(20\\d{2})\\b`, "i");

const pad = (n: number | string): string => String(n).padStart(2, "0");
const monthOf = (name: string): number => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
const lastDay = (year: number, month: number): string => `${year}-${pad(month)}-${pad(new Date(Date.UTC(year, month, 0)).getUTCDate())}`;

function real(iso: string): string | null {
  const t = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(iso) ? iso : null;
}

/** The day, and the time if given, that a log line starts with: "2026-12-26 09:05 ...", "9 Dec 2026: ...". */
export function leadTime(text: string): { day: string; time: string } | null {
  const iso = LEAD_ISO.exec(text);
  // A bare date later in the sentence is what the line is about, not when it was written.
  if (iso && (iso[2] || /^\W{0,3}20\d{2}-/.test(text)) && real(iso[1]!)) return { day: iso[1]!, time: iso[2] ?? "" };
  const m = LEAD_DAY.exec(text);
  const day = m && real(`${m[3]}-${pad(monthOf(m[2]!))}-${pad(m[1]!)}`);
  if (day) return { day, time: m[4] ? m[4].padStart(5, "0") : "" };
  const month = LEAD_MONTH.exec(text);
  return month ? { day: `${month[2]}-${pad(monthOf(month[1]!))}-01`, time: "" } : null;
}

/** "Early" and "mid" end well before the month does. */
function part(word: string): string | null {
  return /^early$/i.test(word) ? "10" : /^mid$/i.test(word) ? "20" : null;
}

/** The first day of the month, or of the `n` months, that end on this day. */
function monthsBack(end: string, n: number): string {
  return `${end.slice(0, 5)}${pad(Number(end.slice(5, 7)) - n + 1)}-01`;
}

const ISO = /\b(20\d{2}-\d{2}-\d{2})(?:T[\d:.]+Z?)?\b/g;
const DAY_MONTH = new RegExp(`\\b${UP_TO}${DAY}\\s+(?:of\\s+)?${MONTH}${YEAR}`, "gi");
const MONTH_DAY = new RegExp(`\\b${MONTH}\\s+${UP_TO}${DAY}(?!\\d|:)${YEAR}`, "gi");
const MONTH_YEAR = new RegExp(`\\b${MONTH}\\s+(20\\d{2})\\b`, "gi");
const QUARTER = /\bQ([1-4])\s+(20\d{2})\b/g;
/** A month alone counts only after one of these: "April leads support" and "it may rain" name no month. */
const IN_MONTH = new RegExp(`\\b(in|by|during|until|till|before|for|early|mid|late|end of|start of)[\\s-]+${MONTH}`, "gi");
const ALSO_A_NAME = /^(?:apr|may|june?|aug)/i;
/** Left over after the dates above are taken out, these may name a day that is not known. */
const UNCLEAR = /\b(?:January|February|March|April|May|June|July|August|Sept(?:ember)?|October|November|December|Jan|Feb|Aug|Oct|Nov|Dec|Q[1-4])\b|\b\d{1,2}\/\d{1,2}\b|\b\d{1,2}\.\d{1,2}\.\d{2,4}\b/;
/** The line goes on after its date. */
const OPEN_ENDED = /\b(?:since|start(?:s|ed|ing)?|begin(?:s|ning)?|began|onwards?|as of|after|not before|earliest|every|each|daily|weekly|monthly|quarterly|yearly|annual(?:ly)?|renews|recurring|birthday|born|anniversary|next (?:week|month|quarter|year|spring|summer|autumn|winter))\b/i;
const FROM = /\bfrom\s*$/i;
const RANGE = /\d\D{1,8}\d{1,2}\D/;
const TO = /^\s*(?:-|\u2013|to|until|till)\b/i;

/**
 * The last date in a line, when the line was recorded before that date and every date in it is before today.
 * Null when it names no date, when one is today or later, or when any part of it cannot be read for certain.
 */
export function passedDate(text: string, recorded: string | null, today: string): string | null {
  if (!recorded || !/\d|\b[A-Z][a-z]{2}/.test(text)) return null;
  const ends: string[] = [];
  /** One of the dates lay ahead: "filed in August", written in August, is no plan. */
  let ahead = false;
  let sure = true;
  let rest = text;
  const take = (re: RegExp, read: (m: string[]) => string | null, wholeMonths = 0): void => {
    rest = rest.replace(re, (...args: unknown[]) => {
      const at = args.find((a) => typeof a === "number")!;
      const whole = args.at(-1) as string;
      const m = args.slice(0, args.indexOf(at)) as string[];
      const end = read(m);
      if (end === null) sure = false;
      else {
        ends.push(end);
        const first = wholeMonths > 0 ? monthsBack(end, wholeMonths) : end;
        if (first > recorded) ahead = true;
      }
      if (!RANGE.test(m[0]!) && FROM.test(whole.slice(0, at)) && !TO.test(whole.slice(at + m[0]!.length))) sure = false;
      return " | ";
    });
  };
  /** Without a year, the first such day on or after the day the line was recorded: later than that, a writer gives the year. */
  const next = (make: (year: number) => string | null): string | null => {
    const year = Number(recorded.slice(0, 4));
    const first = make(year);
    return first !== null && first >= recorded ? first : make(year + 1);
  };
  const on = (day: string, month: string, year: string | undefined): string | null => {
    const make = (y: number): string | null => real(`${y}-${pad(monthOf(month))}-${pad(day)}`);
    return year ? make(Number(year)) : next(make);
  };
  take(ISO, (m) => real(m[1]!));
  take(DAY_MONTH, (m) => on(m[2]!, m[3]!, m[4]));
  take(MONTH_DAY, (m) => on(m[3]!, m[1]!, m[4]));
  take(MONTH_YEAR, (m) => lastDay(Number(m[2]), monthOf(m[1]!)), 1);
  take(QUARTER, (m) => lastDay(Number(m[2]), Number(m[1]) * 3), 3);
  take(IN_MONTH, (m) => (ALSO_A_NAME.test(m[2]!) && !/^(?:in|early|mid|late|end of|start of)$/i.test(m[1]!) ? null : next((y) => (part(m[1]!) ? `${y}-${pad(monthOf(m[2]!))}-${part(m[1]!)}` : lastDay(y, monthOf(m[2]!))))), 1);
  if (!sure || ends.length === 0 || UNCLEAR.test(rest) || OPEN_ENDED.test(rest)) return null;
  // A year alone, "the 2027 plan", reaches to its end.
  if ([...rest.matchAll(/\b20\d{2}\b/g)].some(([y]) => y >= today.slice(0, 4))) return null;
  const last = ends.sort().at(-1)!;
  return ahead && last < today ? last : null;
}
