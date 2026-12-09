// Deterministic extractor (DESIGN 7.11): turns a NoteDoc into candidate facts and a list of
// skipped spans with the reason for each. No model, no randomness: the same note always gives the
// same output, and every decision comes from a named rule in extract-rules.ts.
//
// Order of work:
//  1. Collect spans: summary and note sections first, then the owner's private notes, then
//     transcript turns, so a fact said in both places keeps the summary's wording.
//  2. Each section item or turn is checked whole by the privacy filter and the injection rules; a
//     refused item is skipped whole and its text is withheld from the skip list.
//  3. Items are split into sentences and, where two independent facts share a sentence, clauses.
//  4. A span that is a question, small talk, an action item or a hedge is skipped with that reason.
//  5. A span that states nothing a kept candidate does not is skipped as "duplicate-in-note".
//  6. A fragment, or a transcript sentence with no durable signal, is skipped; the rest are
//     cleaned into candidates (a bullet gains its heading's subject when it does not name it, and a
//     release note's item gains the release's name and version from the title, kept as `topic`).
//     A fact that names a later start ("from 1 January 2027") gets it as `effectiveFrom`.
//  7. Each candidate says how the note presents it (`basis`: record, conversation, prose or
//     background) and whether it is second hand (hearsay, or the other party on a third company), so
//     the plan can leave such facts to a person.
//  When the note has a summary as well as a transcript, the summary is the record and the transcript
//  only backs it up: a transcript sentence is kept only when it gives a lasting value (a number, an
//  amount or a date) and shares none with the summary.
// Runtime-agnostic: no Node or Workers imports.
import { scanPrivacy } from "../privacy.ts";
import type { Provenance } from "../types.ts";
import type { Candidate, CandidateBasis, CandidateOrigin, Extractor, NoteDoc, NoteSection, Skipped, SkipKind, TranscriptTurn } from "./types.ts";
import { effectiveFrom } from "./extract-dates.ts";
import { credentialLabels, hasLastingValue, headingKind, injectionLabels, isHearsay, statementReason, substanceReason } from "./extract-rules.ts";
import { aboutThirdParty, buildSides, sectionProvenance, turnProvenance, type Sides } from "./extract-sides.ts";
import {
  cleanFactText,
  collectProperNouns,
  coveredBy,
  joinPointingBack,
  releaseTopic,
  signature,
  splitClauses,
  splitSentences,
  valueKeys,
  withHeadingTopic,
  type Signature,
} from "./extract-text.ts";

/**
 * Privacy context for candidates. The target file is not known until matching; the write path
 * runs the filter again against the real path (people/ files are stricter on health data).
 */
const PRIVACY_CONTEXT = { path: "inbox/ingest.md" };

/** A candidate kept so far, with the signature later spans are deduped against. */
interface Kept {
  candidate: Candidate;
  sig: Signature;
}

interface Context {
  note: NoteDoc;
  sides: Sides;
  properNouns: Set<string>;
  turns: { turn: TranscriptTurn; sig: Signature }[];
  kept: Kept[];
  skipped: Skipped[];
  /** The values the note's summary gives, when it has a summary beside its transcript; else undefined. */
  summaryValues?: Set<string>;
  /** A release note's name and version ("Snoozly 2.3"), from its title. */
  release?: { topic: string; version: string };
}

/** Why an item may not be read at all: a privacy or injection finding, or undefined if it is clean. */
function refusal(text: string): { kind: SkipKind; labels: string[] } | undefined {
  const extra = injectionLabels(text);
  const findings = scanPrivacy(text, PRIVACY_CONTEXT);
  const injection = [...extra, ...findings.filter((f) => f.category === "injection").map((f) => f.excerpt.replace(/^\[|\]$/g, ""))];
  if (injection.length > 0) return { kind: "injection", labels: [...new Set(injection)] };
  const privacy = [...findings.map((f) => f.category), ...credentialLabels(text)];
  if (privacy.length > 0) return { kind: "privacy", labels: [...new Set(privacy)] };
  return undefined;
}

/** The skip-list entry for a refused item: where it is and why, never the text itself. */
function withheld(kind: SkipKind, labels: string[], where: string): Skipped {
  const what = kind === "injection" ? "possible instructions to an agent" : "private data";
  return { kind, text: `[withheld: ${what} (${labels.join(", ")}) in ${where}]` };
}

interface SpanSource {
  origin: Omit<CandidateOrigin, "quote">;
  /** The sentence the span came from, kept verbatim as the candidate's quote. */
  quote: string;
  /**
   * What a span needs beyond being a statement: nothing (summary bullets, typed notes), a durable
   * signal (transcript sentences, see substanceReason), or a value the summary does not give
   * (transcript sentences in a note that has a summary).
   */
  signal: "none" | "durable" | "new-value";
  /** Heading whose subject is added to a bullet that does not name it (sections only). */
  heading?: string;
  provenance: (sig: Signature) => Provenance;
  basis: CandidateBasis;
}

/**
 * Headings under which a decision note explains rather than decides: the facts there are background,
 * which a person may want to see but ingest never writes by itself.
 */
const BACKGROUND_HEADING = /^(?:\d+[.)]\s*)?(?:context|background|history|why|rationale|reasons?|reasoning|problem|motivation|situation|drivers?)\b/i;

/** Sentences in an item from which it is read as running prose rather than a list entry. */
const PROSE_SENTENCES = 3;

/**
 * How the note presents a section item (see Candidate.basis): a decision note's context is background;
 * a paragraph of three or more sentences, or a release note's untitled opening text, is prose; the rest
 * (bullets, short paragraphs, decisions, typed notes) is a record.
 */
function sectionBasis(note: NoteDoc, heading: string, item: string, part: "section" | "private"): CandidateBasis {
  if (part === "private") return "record";
  if (note.format === "decision-note" && BACKGROUND_HEADING.test(heading.trim())) return "background";
  if (splitSentences(item).length >= PROSE_SENTENCES) return "prose";
  if (note.format === "release-note" && heading === "") return "prose";
  return "record";
}

/**
 * The span as the skip rules should read it: a release note's version names the release ("2.3 is our
 * biggest release yet"), it is not a value, so it is read as the words "this release".
 */
function withoutVersion(ctx: Context, span: string): string {
  return ctx.release ? span.split(ctx.release.version).join("this release") : span;
}

/** Why a transcript sentence in a note with a summary adds nothing, or undefined if it adds a value. */
function summaryReason(ctx: Context, span: string, sig: Signature): SkipKind | undefined {
  const values = valueKeys(sig);
  if (values.some((v) => ctx.summaryValues?.has(v))) return "duplicate-in-note";
  if (values.length === 0 || !hasLastingValue(span)) return "chit-chat";
  return undefined;
}

function isStatement(ctx: Context, span: string): boolean {
  return statementReason(withoutVersion(ctx, span)) === undefined;
}

function addSpan(ctx: Context, span: string, src: SpanSource): void {
  const plain = withoutVersion(ctx, span);
  const statement = statementReason(plain);
  if (statement) {
    ctx.skipped.push({ kind: statement, text: span });
    return;
  }
  const sig = signature(span, ctx.properNouns);
  if (ctx.kept.some((k) => coveredBy(sig, k.sig))) {
    ctx.skipped.push({ kind: "duplicate-in-note", text: span });
    return;
  }
  const substance = substanceReason(plain, src.signal !== "none") ?? (src.signal === "new-value" ? summaryReason(ctx, span, sig) : undefined);
  if (substance) {
    ctx.skipped.push({ kind: substance, text: span });
    return;
  }
  const text = cleanFactText(span, ctx.sides.names);
  const asOf = ctx.note.decidedAt ?? ctx.note.date;
  const starts = effectiveFrom(text, asOf);
  const { full, topic } = topical(ctx, text, src.heading);
  const provenance = src.provenance(sig);
  // Hearsay is second hand whoever passes it on; the other party talking about a third company is too.
  const secondHand = isHearsay(span) || (provenance === "observed" && aboutThirdParty(span, ctx.sides, ctx.properNouns, ctx.note.title));
  ctx.kept.push({
    sig,
    candidate: {
      text: full,
      provenance: secondHand ? "observed" : provenance,
      source: ctx.note.sourceId,
      asOf,
      ...(starts ? { effectiveFrom: starts } : {}),
      ...(topic ? { topic } : {}),
      origin: { ...src.origin, quote: src.quote },
      basis: src.basis,
      ...(secondHand ? { secondHand: true } : {}),
    },
  });
}

/** The candidate text with the subject it needs to stand alone (the release's name, else the heading's), and that subject when one was added. */
function topical(ctx: Context, text: string, heading: string | undefined): { full: string; topic?: string } {
  if (ctx.release) return text.includes(ctx.release.version) ? { full: text } : { full: `${ctx.release.topic}: ${text}`, topic: ctx.release.topic };
  if (heading === undefined) return { full: text };
  const full = withHeadingTopic(text, heading, ctx.properNouns);
  return full === text ? { full } : { full, topic: full.slice(0, full.length - text.length - 2) };
}

function addSections(ctx: Context, sections: readonly NoteSection[], part: "section" | "private"): void {
  for (const section of sections) {
    section.items.forEach((item, i) => {
      const where = `${part === "private" ? "private notes" : "section"} "${section.heading}", item ${i + 1}`;
      const refused = refusal(item);
      if (refused) {
        ctx.skipped.push(withheld(refused.kind, refused.labels, where));
        return;
      }
      const byHeading = headingKind(section.heading, item);
      if (byHeading) {
        ctx.skipped.push({ kind: byHeading, text: item.trim() });
        return;
      }
      const basis = sectionBasis(ctx.note, section.heading, item, part);
      for (const sentence of joinPointingBack(splitSentences(item).flatMap((s) => answerAfterQuestion(ctx, s)), (s) => isStatement(ctx, s))) {
        for (const clause of splitClauses(sentence)) {
          addSpan(ctx, clause, {
            origin: { part, label: section.heading },
            quote: sentence,
            signal: "none",
            ...(part === "section" ? { heading: section.heading } : {}),
            provenance: (sig) => (part === "private" ? "stated" : sectionProvenance(clause, sig, ctx.turns, ctx.sides, ctx.note.author)),
            basis,
          });
        }
      }
    });
  }
}

/**
 * "Wren asked whether hosts can say X; Alex said no, we cannot say it": a reported question and its
 * answer in one sentence. The question is skipped like any question, and the answer is read on its own.
 */
function answerAfterQuestion(ctx: Context, sentence: string): string[] {
  const at = sentence.indexOf("; ");
  if (at < 0) return [sentence];
  const [question, answer] = [sentence.slice(0, at), sentence.slice(at + 2)];
  if (statementReason(withoutVersion(ctx, question)) !== "question" || statementReason(withoutVersion(ctx, answer)) === "question") return [sentence];
  return [question, answer];
}

function speakerLabel(turn: TranscriptTurn, note: NoteDoc): string {
  if (turn.speaker) return turn.speaker;
  if (turn.side === "me") return note.owner ?? "Me";
  return turn.side === "them" ? "Them" : "Unknown speaker";
}

function addTranscript(ctx: Context): void {
  ctx.note.transcript.forEach((turn, i) => {
    const label = speakerLabel(turn, ctx.note);
    const refused = refusal(turn.text);
    if (refused) {
      ctx.skipped.push(withheld(refused.kind, refused.labels, `transcript turn ${i + 1} (${label})`));
      return;
    }
    const provenance = turnProvenance(turn, ctx.sides);
    for (const sentence of joinPointingBack(splitSentences(turn.text), (s) => isStatement(ctx, s))) {
      for (const clause of splitClauses(sentence)) {
        addSpan(ctx, clause, {
          origin: { part: "transcript", label },
          quote: sentence,
          signal: ctx.summaryValues ? "new-value" : "durable",
          provenance: () => provenance,
          basis: "conversation",
        });
      }
    }
  });
}

function allText(note: NoteDoc): string[] {
  const out = [note.title];
  for (const s of [...note.sections, ...note.privateNotes]) out.push(s.heading, ...s.items);
  for (const t of note.transcript) out.push(t.text);
  return out;
}

export class DeterministicExtractor implements Extractor {
  readonly name = "deterministic";

  extract(note: NoteDoc): Promise<{ candidates: Candidate[]; skipped: Skipped[] }> {
    const sides = buildSides(note);
    const properNouns = collectProperNouns(allText(note), [...sides.names]);
    const hasSummary = note.transcript.length > 0 && note.sections.some((s) => s.items.length > 0);
    const release = note.format === "release-note" ? releaseTopic(note.title) : undefined;
    const ctx: Context = {
      note,
      sides,
      properNouns,
      turns: note.transcript.map((turn) => ({ turn, sig: signature(turn.text, properNouns) })),
      kept: [],
      skipped: [],
      ...(hasSummary ? { summaryValues: new Set(note.sections.flatMap((s) => s.items.flatMap((i) => valueKeys(signature(i, properNouns))))) } : {}),
      ...(release ? { release } : {}),
    };
    addSections(ctx, note.sections, "section");
    addSections(ctx, note.privateNotes, "private");
    addTranscript(ctx);
    return Promise.resolve({ candidates: ctx.kept.map((k) => k.candidate), skipped: ctx.skipped });
  }
}
