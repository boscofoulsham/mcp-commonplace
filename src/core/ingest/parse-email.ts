// Email-style notes (DESIGN 7.11): a note saved from a mail client, with From/To/Date/Subject headers
// above the body. The markdown reader reads the body; this module finds the header block and cuts what
// is not the message itself: quoted replies and forwarded history (older text, often from someone
// else), the greeting and the sign-off and signature. Runtime-agnostic: no Node or Workers imports.
import { cleanInline, parseField, sanitiseBody } from "./parse-text.ts";

/** Header keys a mail client writes above a message. */
const HEADER_KEYS = new Set(["from", "to", "cc", "bcc", "date", "sent", "subject"]);

export interface EmailHeader {
  /** Header values by lower-case key; a repeated key keeps its first value. */
  fields: Map<string, string>;
  /** The lines after the header block, quoted text and signature removed. */
  body: string[];
}

/**
 * The header block when `text` starts like a saved email (after at most one title line): two or more
 * header fields, one of them From or Subject, on consecutive lines. Null for anything else, so an
 * ordinary note with a "Date:" line is never read as an email.
 */
export function readEmailHeader(text: string): EmailHeader | null {
  const lines = sanitiseBody(text).split("\n");
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === "") i++;
  // A title line ("# Fwd: pilot numbers") may sit above the headers.
  if (i < lines.length && !headerField(lines[i]!)) i++;
  const fields = new Map<string, string>();
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") break;
    const field = headerField(line);
    if (field) {
      if (!fields.has(field.key)) fields.set(field.key, field.value);
      continue;
    }
    // A folded header continues on an indented line.
    const last = [...fields.keys()].pop();
    if (/^\s+\S/.test(line) && last !== undefined) {
      fields.set(last, `${fields.get(last)!} ${line.trim()}`);
      continue;
    }
    break;
  }
  if (fields.size < 2 || !(fields.has("from") || fields.has("subject"))) return null;
  return { fields, body: messageLines(lines.slice(i)) };
}

function headerField(line: string): { key: string; value: string } | null {
  const field = parseField(cleanInline(line.replace(/^\s*[-*]\s+/, "")));
  return field && HEADER_KEYS.has(field.key) ? field : null;
}

/** "On Tue, 24 Nov 2026 at 10:02, Fiona Marsh <fiona@...> wrote:" and "-----Original Message-----" start older mail. */
const QUOTE_INTRO = /^\s*(?:on\b.{0,200}\bwrote:\s*$|-{2,}\s*original message\s*-{2,}\s*$)/i;
/** "---------- Forwarded message ---------": what follows is someone else's message, header block first. */
const FORWARD_MARK = /^\s*-{2,}\s*(?:begin )?forwarded message:?\s*-*\s*$/i;
/** "-- " on its own line opens a signature by convention. */
const SIGNATURE = /^--\s?$/;
const GREETING = /^\s*(?:hi|hello|hey|dear|morning|afternoon|evening|good (?:morning|afternoon|evening))\b[^.!?]{0,40}[,!]?\s*$/i;
const SIGN_OFF = /^(?:thanks|thank you|many thanks|thanks again|thanks all|best|best wishes|all the best|kind regards|regards|warm regards|cheers|speak soon|talk soon)\s*[,.!]?$/i;

/** "Thanks,", "Best wishes" or "Cheers, Fiona" alone on a line; "Thanks for the numbers." is a sentence, not a sign-off. */
function isSignOff(line: string): boolean {
  const t = line.trim();
  return SIGN_OFF.test(t) || SIGN_OFF.test(t.replace(/[,\s]+\p{Lu}[\p{L}'’-]*$/u, ""));
}
/** A sign-off only ends the message when at most this many lines (a name, a role, a phone number) follow it. */
const SIGN_OFF_TAIL = 6;

/**
 * The message itself: quoted lines ("> ...") dropped, everything from a reply's quote introduction or
 * a signature marker cut, the header block of a forwarded message dropped (its body is kept: it is
 * what was forwarded), and the opening greeting and the closing sign-off with the lines under it removed.
 */
export function messageLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  let inForwardHeader = false;
  for (const line of lines) {
    if (QUOTE_INTRO.test(line) || SIGNATURE.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    if (FORWARD_MARK.test(line)) {
      inForwardHeader = true;
      continue;
    }
    if (inForwardHeader) {
      if (headerField(line)) continue;
      inForwardHeader = false;
      if (line.trim() === "") continue;
    }
    out.push(line);
  }
  const first = out.findIndex((l) => l.trim() !== "");
  if (first >= 0 && GREETING.test(out[first]!)) out.splice(first, 1);
  const content = out.map((l, i) => ({ l, i })).filter((x) => x.l.trim() !== "");
  const tail = content.slice(-(SIGN_OFF_TAIL + 1));
  const signOff = tail.find((x) => isSignOff(x.l));
  return signOff ? out.slice(0, signOff.i) : out;
}

/**
 * People in an address header, each kept with its address so the sides of the note can be told apart
 * by domain: '"Fiona Marsh" <fiona@wellway.example>, alex@snoozly.example'. Commas inside quotes are
 * part of a name.
 */
export function splitAddresses(value: string): string[] {
  const parts = value.match(/(?:"[^"]*"|[^,;"])+/g) ?? [];
  return parts.map((p) => p.replace(/"/g, "").replace(/\s+/g, " ").trim()).filter((p) => p !== "");
}

/** "Re: Fwd: Pilot numbers" as "Pilot numbers". */
export function cleanSubject(subject: string): string {
  return subject.replace(/^(?:\s*(?:re|fwd?|aw|wg)\s*:\s*)+/i, "").trim();
}
