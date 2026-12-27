// The day a log line starts with, which orders the lines of a log. No other date in a line is read.

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\b\\.?";
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?";

const LEAD_ISO = /^.{0,50}?\b(20\d{2}-\d{2}-\d{2})(?:[T ,]+~?(\d{2}:\d{2}))?/;
const LEAD_DAY = new RegExp(`^\\W{0,3}(?:as of )?${DAY}\\s+${MONTH}\\s+(20\\d{2})(?:[ ,]+(?:at )?~?(\\d{1,2}:\\d{2}))?`, "i");
const LEAD_MONTH = new RegExp(`^\\W{0,3}(?:as of )?(?:early |mid |late )?${MONTH}\\s+(20\\d{2})\\b`, "i");

const pad = (n: number | string): string => String(n).padStart(2, "0");
const monthOf = (name: string): number => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;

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
