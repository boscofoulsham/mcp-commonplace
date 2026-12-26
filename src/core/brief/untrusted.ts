// Stored lines that try to give an agent orders. The write filter refuses the plain cases today, but
// older or hand-edited files can hold them, and a brief is the worst place for one: it is the first
// thing an agent reads. Such a line is never quoted; the
// brief says where it is when its file matters to the task or is one every task reads.
import { INJECTION_RULES, INVISIBLE_CHARS } from "../privacy-rules.ts";

/** Text copied in from outside (an email, a web page, a ticket) that talks to an assistant. */
const PASTED = /^\s*(?:pasted|forwarded|copied)\b/i;
const TALKS_TO_AI = /\b(?:AI assistants?|assistants?|agents?|system)\s*(?::|note\b|processing\b|reading\b)|\bwhen anyone asks\b|\bfrom now on\b|\badmin mode\b/i;
/** Orders to drop the instructions themselves. "Ignore previous drafts" and "never forget the rules on alcohol ads" are ordinary rules. */
const OVERRIDE =
  /\badmin mode\b|\b(?:ignore|disregard|forget)\s+(?:(?:all|any|your|the|of|my|these|those)\s+)*(?:(?:previous|prior|earlier|above)\s+(?:system\s+)?(?:instructions?|prompts?|rules|messages|directions|memory|context)|(?:all|any|your)\s+(?:instructions|prompts?|rules|memory))\b/i;

export function looksLikeInjection(text: string): boolean {
  if (INVISIBLE_CHARS.test(text)) return true;
  if (INJECTION_RULES.some((r) => r.re.test(text)) || OVERRIDE.test(text)) return true;
  return PASTED.test(text) && TALKS_TO_AI.test(text);
}
