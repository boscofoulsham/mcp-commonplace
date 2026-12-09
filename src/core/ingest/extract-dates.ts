// Effective dates for extracted facts (DESIGN 7.11): a fact that says it starts later than the note
// ("the fee rises to £4.50 from 1 January 2027", "starting 1 December") is true from that day, not
// from the day the note was written. Runtime-agnostic: no Node or Workers imports.
import { isIsoDate } from "../temporal.ts";

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH = "(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\\.?";

/** Words that introduce a start date. "As of" is left out: it dates a reading ("as of today, 9 people"), not a change. */
const START = "(?:from|starting(?:\\s+(?:on|from))?|effective(?:\\s+(?:on|from))?|with effect from|takes? effect(?:\\s+on)?|comes? into (?:force|effect)(?:\\s+on)?|begins?(?:\\s+on)?)\\s+(?:on\\s+)?(?:the\\s+)?";

const DAY_MONTH = new RegExp(`\\b${START}(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?\\s+${MONTH}(?:,?\\s+(\\d{4}))?\\b`, "gi");
const MONTH_DAY = new RegExp(`\\b${START}${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`, "gi");
const ISO = new RegExp(`\\b${START}(\\d{4})-(\\d{2})-(\\d{2})\\b`, "gi");

/** "from 21 December to 4 January" is a span, and "moves from 12 January to 19 January" names the old value: neither is a start. */
const RANGE_AFTER = /^\s*(?:to|until|till|through|and|[-–])\s/i;

function monthIndex(word: string): number {
  const w = word.toLowerCase().replace(/\.$/, "");
  return MONTHS.findIndex((m) => m.startsWith(w.slice(0, 3))) + 1;
}

function iso(y: number, m: number, d: number): string | undefined {
  const s = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return isIsoDate(s) ? s : undefined;
}

function dayDiff(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

/** A day and month without a year means the one nearest the note: "1 January" in a November note is next January. */
function nearestYear(m: number, d: number, reference: string): string | undefined {
  const y = Number(reference.slice(0, 4));
  const options = [y - 1, y, y + 1].flatMap((year) => iso(year, m, d) ?? []);
  return options.sort((a, b) => dayDiff(a, reference) - dayDiff(b, reference))[0];
}

/**
 * The date a fact says it takes effect, when that is after `reference` (the note or decision date,
 * YYYY-MM-DD); undefined when the text names no start, or only a start on or before the reference
 * (a past start does not move the fact's date: the note is when memory learnt it).
 */
export function effectiveFrom(text: string, reference: string): string | undefined {
  const found: { index: number; date: string | undefined }[] = [];
  const collect = (re: RegExp, make: (m: RegExpExecArray) => string | undefined): void => {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (RANGE_AFTER.test(text.slice(m.index + m[0].length, m.index + m[0].length + 12))) continue;
      found.push({ index: m.index, date: make(m) });
    }
  };
  collect(DAY_MONTH, (m) => (m[3] ? iso(Number(m[3]), monthIndex(m[2]!), Number(m[1])) : nearestYear(monthIndex(m[2]!), Number(m[1]), reference)));
  collect(MONTH_DAY, (m) => (m[3] ? iso(Number(m[3]), monthIndex(m[1]!), Number(m[2])) : nearestYear(monthIndex(m[1]!), Number(m[2]), reference)));
  collect(ISO, (m) => iso(Number(m[1]), Number(m[2]), Number(m[3])));
  const first = found.sort((a, b) => a.index - b.index)[0]?.date;
  return first !== undefined && first > reference ? first : undefined;
}
