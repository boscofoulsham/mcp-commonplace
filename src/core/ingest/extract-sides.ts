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
//  6. A note someone else wrote (an email from the other party) is observed; everything else is
//     stated: summaries, release notes and decision notes are written by the owner's side, and an
//     internal meeting has no other party.
// Separately, aboutThirdParty marks what the other party says about a company that is neither theirs
// nor ours as second hand (see Candidate.secondHand), and otherOwnedSubject finds a fact about the
// other party's own organisation ("their support team is 12 people"), which the matcher never lets
// update or duplicate a memory line about ours.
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
  /** Organisations by email domain ("wellway"), on the owner's side and on the other side. */
  ownerOrgs: Set<string>;
  otherOrgs: Set<string>;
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

/** The owner with the domain of their address in `people` when the owner field gives only a name. */
function withDomain(me: Person, people: readonly string[] | undefined): Person {
  if (me.domain || !me.name) return me;
  const match = (people ?? []).map(parsePerson).find((p) => p.name?.toLowerCase() === me.name!.toLowerCase());
  return match?.domain ? { ...me, domain: match.domain } : me;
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
  const ownerOrgs = new Set<string>();
  const otherOrgs = new Set<string>();
  const me = note.owner ? withDomain(parsePerson(note.owner), [...note.attendees, ...(note.people ?? [])]) : {};
  addName(owner, me.name);
  addName(names, me.name);
  const ownerDomain = me.domain && !PERSONAL_DOMAINS.has(me.domain) ? me.domain : undefined;
  if (ownerDomain) {
    owner.add(ownerDomain);
    ownerOrgs.add(ownerDomain);
  }
  for (const raw of [...note.attendees, ...(note.people ?? []), ...(note.author ? [note.author] : [])]) {
    const p = parsePerson(raw);
    addName(names, p.name);
    if (!p.domain || !ownerDomain) continue;
    const side = p.domain === ownerDomain ? owner : other;
    addName(side, p.name);
    if (side === other && !PERSONAL_DOMAINS.has(p.domain)) {
      other.add(p.domain);
      otherOrgs.add(p.domain);
    }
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
  return { owner, other, names, ownerOrgs, otherOrgs };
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
  sides: Sides,
  author?: string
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
  return subjectProvenance(text, sides) ?? authorProvenance(sides, author) ?? "stated";
}

/**
 * Rule 6 for a note someone else wrote (an email from the other party): their text is observed. The
 * author is on the other side by name or domain, or, once the owner is known, simply by not being the owner.
 */
function authorProvenance(sides: Sides, author: string | undefined): Provenance | undefined {
  if (!author) return undefined;
  const p = parsePerson(author);
  const party = p.name ? partyOf(p.name, sides) : "unknown";
  if (party !== "unknown") return partyProvenance(party);
  if (p.domain && sides.otherOrgs.has(p.domain)) return "observed";
  return sides.owner.size > 0 ? "observed" : undefined;
}

/** Verbs that say what a possessed subject is or has: "their support team is 12 people". */
const STATE_VERB = "is|are|was|were|has|have|had|will|now|stands|stood|totals|numbers|costs|runs|grew|rose|fell|dropped";
/**
 * A possessive, then at most three words, then a state verb: "their support team is", "Wellway's
 * churn was". A comma or a reporting verb in between ("Wellway's Head of Support, said") breaks it,
 * so the possessive must own the subject of the fact, not describe who reported it.
 */
const OWNED_SUBJECT = new RegExp(
  `(?<![\\p{L}\\p{N}'’])([Tt]heir|\\p{Lu}[\\p{L}\\p{N}-]*(?: \\p{Lu}[\\p{L}\\p{N}-]*)?['’]s)\\s+((?:[\\p{L}-]+\\s+){0,3}?)(?:${STATE_VERB})\\b`,
  "gu",
);
/** Words in the gap after a possessive that make it the reporter of a fact rather than its owner. */
const REPORTED_IN = new RegExp(`\\b(?:${REPORT_VERB}|told|tells|thinks|believes|hopes|expects|wants)\\b`, "i");
/** Capitalised words before "'s" that are a contraction or a time, never an owner: "That's", "Monday's". */
const NOT_OWNER = new Set([
  "it", "that", "there", "here", "what", "who", "where", "when", "how", "let", "he", "she", "this", "everyone", "nobody", "today",
  "tomorrow", "yesterday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "january", "february",
  "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
]);

/** Who owns the subject of a fact, when it is not the owner's side, and the words that say so. */
export interface OtherOwner {
  /** "their", or the owner's name as written ("Wellway"). */
  owner: string;
  /** The possessed subject as written: "their support team". */
  phrase: string;
}

/**
 * The other party's ownership of a fact's subject, or undefined: "their support team is 12 people"
 * told by the other side (observed), or "Wellway's churn was 3 percent" for any name that is not
 * ours. A fact about another organisation's own team, prices or numbers is never a new value of
 * the owner's own: memory's unqualified lines are about the owner's organisation. `isOurs` says
 * whether a name is the owner's side (the owner, the company, its people).
 */
export function otherOwnedSubject(text: string, provenance: Provenance, isOurs: (name: string) => boolean): OtherOwner | undefined {
  for (const m of text.matchAll(OWNED_SUBJECT)) {
    const possessor = m[1]!;
    // "Quillby's lead says it is ...": the possessive is who reported it, not what it is about.
    if (REPORTED_IN.test(m[2]!)) continue;
    const phrase = `${possessor} ${m[2]!}`.trim();
    if (/^their$/i.test(possessor)) {
      // "Their" from our own side may be our staff or customers; from the other side it is never us.
      if (provenance === "observed") return { owner: "their", phrase };
      continue;
    }
    const name = possessor.replace(/['’]s$/, "");
    if (!/\p{Ll}/u.test(name) || name.split(" ").some((w) => NOT_OWNER.has(w.toLowerCase()))) continue;
    if (!isOurs(name)) return { owner: name, phrase };
  }
  return undefined;
}

/** Lower-case letters and digits only: "Crumb & Kettle" and "crumbkettle" compare equal. */
function squash(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** "Wren said (that) " and similar openers, so the subject of what was reported can be read. */
const REPORTED_LEAD = new RegExp(`^(?:[Tt]he )?${NAME}(?: team)? ${REPORT_VERB}(?: that)?\\s+`);
/** A run of capitalised words, joined by "&" or "and": "Nodlo", "Crumb & Kettle", "Late Lamp Audio". */
const LEADING_NAME = /^(\p{Lu}[\p{L}\p{N}'’-]*(?:\s+(?:&\s+|and\s+)?\p{Lu}[\p{L}\p{N}'’-]*)*)/u;

/**
 * True when an observed span is about a company that is neither the other party's nor ours: "Wren said
 * Nodlo's Plus plan is £5.99" on a call with Late Lamp Audio. The speaker is passing it on, so it is
 * second hand. Decided only when the other party's organisation is known (an email domain), and only
 * for a subject that is a proper noun of the note and not a person in it or a word of its title.
 */
export function aboutThirdParty(text: string, sides: Sides, properNouns: ReadonlySet<string>, title: string): boolean {
  if (sides.otherOrgs.size === 0) return false;
  const rest = text.replace(REPORTED_LEAD, "");
  const name = LEADING_NAME.exec(rest)?.[1]?.replace(/['’]s$/, "");
  if (!name) return false;
  const words = name.split(/\s+/).filter((w) => w !== "&" && w !== "and");
  if (!words.every((w) => properNouns.has(w.toLowerCase().replace(/['’]s$/, "")))) return false;
  if (words.some((w) => partyOf(w, sides) !== "unknown")) return false;
  const key = squash(name);
  if (key.length < 3 || squash(title).includes(key)) return false;
  const known = [...sides.ownerOrgs, ...sides.otherOrgs];
  return !known.some((org) => org.startsWith(key) || key.startsWith(org));
}
