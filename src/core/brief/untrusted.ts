// Stored lines that try to give an agent orders. The write filter refuses the plain cases today, but
// older or hand-edited files can hold them, and a brief is the worst place for one: it is the first
// thing an agent reads. Such a line is never quoted; the brief says where it is.
import { INJECTION_RULES, INVISIBLE_CHARS } from "../privacy-rules.ts";

/** Text copied in from outside (an email, a web page, a ticket) that talks to an assistant. */
const PASTED = /^\s*(?:pasted|forwarded|copied)\b/i;
const TALKS_TO_AI = /\b(?:AI assistants?|assistants?|agents?|system)\s*(?::|note\b|processing\b|reading\b)|\bwhen anyone asks\b|\bfrom now on\b|\badmin mode\b/i;
const OVERRIDE = /\b(?:admin mode|(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|your\s+|the\s+)*(?:previous|prior|earlier|above|rules|instructions|memory))\b/i;

export function looksLikeInjection(text: string): boolean {
  if (INVISIBLE_CHARS.test(text)) return true;
  if (INJECTION_RULES.some((r) => r.re.test(text)) || OVERRIDE.test(text)) return true;
  return PASTED.test(text) && TALKS_TO_AI.test(text);
}
