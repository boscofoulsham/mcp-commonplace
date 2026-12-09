// Provenance for extracted facts (DESIGN 7.11): who in the note said or decided a thing.
//
// The rule, in order (the first that decides wins):
//  1. Transcript turns follow their side: "me" is stated, "them" is observed. A turn with an unknown
//     side is stated only when its speaker is known to be on the owner's side; otherwise observed,
//     because observed is the weaker claim.
//  2. The owner's private notes are stated.
//  3. Explicit attribution in a bullet: "Fiona said ...", "per Wellway", "according to Fiona",
//     "their data team ...", or a tail such as "(Fiona)". Attributed to the owner, the owner's
//     organisation or "we" it is stated; to anyone else (named or not) it is observed.
//  4. A bullet that matches a transcript turn (shared numbers, names and words) takes that turn's
//     side, so an AI summary of what the other party said stays observed.
//  5. A bullet whose subject is a person or organisation known to be on the other side (a "them"
//     speaker, or an attendee whose email domain differs from the owner's) is observed.
//  6. Everything else is stated: summaries, release notes and decision notes are written by the
//     owner's side, and an internal meeting has no other party.
// Runtime-agnostic: no Node or Workers imports.
import type { Provenance } from "../types.ts";
import type { NoteDoc, TranscriptTurn } from "./types.ts";
import { overlapScore, type Signature } from "./extract-text.ts";

export type Party = "owner" | "other" | "unknown";

/** Who is on which side of the note, by lower-cased full name, first name and organisation. */
export interface Sides {
  owner: Set<string>;
  other: Set<string>;
  /** Display names of everyone in the note, for label and tail stripping. */
  names: Set<string>;
}

/** Free-mail domains say nothing about an organisation. */
const PERSONAL_DOMAINS = new Set(["gmail", "googlemail", "outlook", "hotmail", "icloud", "yahoo", "proton", "protonmail", "me", "live"]);

interface Person {
  name?: string;
  domain?: string;
}

/** Reads "Fiona Marsh", "fiona@wellway.example" or "Fiona Marsh <fiona@wellway.example>". */
export function parsePerson(raw: string): Person {
  const email = /<?([^\s<>@]+)@([^\s<>]+?)>?\s*$/.exec(raw.trim());
  const name = raw.replace(/<?[^\s<>@]+@[^\s<>]+>?/, "").trim();
  const domain = email?.[2]?.toLowerCase().split(".")[0];
  return { ...(name ? { name } : {}), ...(domain ? { domain } : {}) };
}

function addName(set: Set<string>, name: string | undefined): void {
  if (!name) return;
  const full = name.trim().toLowerCase();
  if (!full) return;
  set.add(full);
  const first = full.split(/\s+/)[0];
  if (first) set.add(first);
}

export function buildSides(note: NoteDoc): Sides {
  const owner = new Set<string>();
  const other = new Set<string>();
  const names = new Set<string>();
  const me = note.owner ? parsePerson(note.owner) : {};
  addName(owner, me.name);
  addName(names, me.name);
  const ownerDomain = me.domain && !PERSONAL_DOMAINS.has(me.domain) ? me.domain : undefined;
  if (ownerDomain) owner.add(ownerDomain);
  for (const raw of note.attendees) {
    const p = parsePerson(raw);
    addName(names, p.name);
    if (!p.domain || !ownerDomain) continue;
    const side = p.domain === ownerDomain ? owner : other;
    addName(side, p.name);
    if (side === other && !PERSONAL_DOMAINS.has(p.domain)) other.add(p.domain);
  }
  for (const turn of note.transcript) {
    addName(names, turn.speaker);
    if (turn.side === "me") addName(owner, turn.speaker);
    if (turn.side === "them") addName(other, turn.speaker);
  }
  // A name heard on both sides (a shared first name) decides nothing.
  for (const n of owner) {
    if (other.has(n)) {
      owner.delete(n);
      other.delete(n);
    }
  }
  return { owner, other, names };
}

export function partyOf(name: string, sides: Sides): Party {
  const key = name.trim().toLowerCase();
  if (sides.owner.has(key)) return "owner";
  if (sides.other.has(key)) return "other";
  const first = key.split(/\s+/)[0] ?? "";
  if (sides.owner.has(first)) return "owner";
  if (sides.other.has(first)) return "other";
  return "unknown";
}

export function turnProvenance(turn: TranscriptTurn, sides: Sides): Provenance {
  if (turn.side === "me") return "stated";
  if (turn.side === "them") return "observed";
  return turn.speaker && partyOf(turn.speaker, sides) === "owner" ? "stated" : "observed";
}

const NAME = "([A-Z][\\w'’-]*(?: [A-Z][\\w'’-]*)?)";
const REPORT_VERB =
  "(?:said|says|reported|reports|confirmed|confirms|mentioned|mentions|told us|shared|noted|notes|explained|flagged|flags|stated|states|announced|announces|claimed|claims)";
const SUBJECT_REPORT = new RegExp(`^(?:[Tt]he )?${NAME}(?: team)? ${REPORT_VERB}\\b`);
const PER = new RegExp(`\\b(?:per|according to) ${NAME}`);
const TAIL = new RegExp(`(?:\\((?:per )?${NAME}\\)|\\s-\\s${NAME})\\s*[.;,!]*\\s*$`);
const OWNER_REPORT = new RegExp(`^(?:we|our team|I) ${REPORT_VERB}\\b`, "i");
const THEIR_SIDE =
  /\btheir\s+(?:\w+\s+)?(?:team|board|committee|finance|data|side|ceo|cfo|cto|director|buyers?|numbers|figures|lawyers?|legal)\b/i;

function partyProvenance(party: Party): Provenance {
  return party === "owner" ? "stated" : "observed";
}

/** Rule 3: explicit attribution inside a bullet, if any. */
export function attributedProvenance(text: string, sides: Sides): Provenance | undefined {
  if (OWNER_REPORT.test(text)) return "stated";
  const named = SUBJECT_REPORT.exec(text) ?? PER.exec(text);
  if (named?.[1]) return partyProvenance(partyOf(named[1], sides));
  const tail = TAIL.exec(text);
  const tailName = tail?.[1] ?? tail?.[2];
  // A tail only counts when it is someone we know: "(UK)" is not an attribution.
  if (tailName && partyOf(tailName, sides) !== "unknown") return partyProvenance(partyOf(tailName, sides));
  if (THEIR_SIDE.test(text)) return "observed";
  return undefined;
}

/** Rule 5: the bullet's subject is known to be on the other side. */
function subjectProvenance(text: string, sides: Sides): Provenance | undefined {
  const subject = /^(?:[Tt]he )?([A-Z][\w'’-]*(?: [A-Z][\w'’-]*)?)/.exec(text)?.[1];
  if (!subject) return undefined;
  const party = partyOf(subject, sides);
  return party === "unknown" ? undefined : partyProvenance(party);
}

/** Minimum overlap (shared keys count 2, shared words 1) for a bullet to be tied to a turn. */
const TURN_MATCH_MIN = 3;

/** Rules 3 to 6 for a summary bullet or a note paragraph. */
export function sectionProvenance(
  text: string,
  sig: Signature,
  turns: readonly { turn: TranscriptTurn; sig: Signature }[],
  sides: Sides
): Provenance {
  const attributed = attributedProvenance(text, sides);
  if (attributed) return attributed;
  let best: TranscriptTurn | undefined;
  let bestScore = TURN_MATCH_MIN - 1;
  for (const t of turns) {
    const score = overlapScore(sig, t.sig);
    // Strictly greater: on a tie the earlier turn (whoever said it first) wins.
    if (score > bestScore) {
      best = t.turn;
      bestScore = score;
    }
  }
  if (best) return turnProvenance(best, sides);
  return subjectProvenance(text, sides) ?? "stated";
}
