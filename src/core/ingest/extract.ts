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
//     cleaned into candidates (a bullet gains its heading's subject when it does not name it).
// Runtime-agnostic: no Node or Workers imports.
import { scanPrivacy } from "../privacy.ts";
import type { Provenance } from "../types.ts";
import type { Candidate, CandidateOrigin, Extractor, NoteDoc, NoteSection, Skipped, SkipKind, TranscriptTurn } from "./types.ts";
import { headingKind, injectionLabels, statementReason, substanceReason } from "./extract-rules.ts";
import { buildSides, sectionProvenance, turnProvenance, type Sides } from "./extract-sides.ts";
import {
  cleanFactText,
  collectProperNouns,
  coveredBy,
  signature,
  splitClauses,
  splitSentences,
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
}

/** Why an item may not be read at all: a privacy or injection finding, or undefined if it is clean. */
function refusal(text: string): { kind: SkipKind; labels: string[] } | undefined {
  const extra = injectionLabels(text);
  const findings = scanPrivacy(text, PRIVACY_CONTEXT);
  const injection = [...extra, ...findings.filter((f) => f.category === "injection").map((f) => f.excerpt.replace(/^\[|\]$/g, ""))];
  if (injection.length > 0) return { kind: "injection", labels: [...new Set(injection)] };
  if (findings.length > 0) return { kind: "privacy", labels: [...new Set(findings.map((f) => f.category))] };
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
  /** Transcript sentences need a durable signal (see substanceReason). */
  requireSignal: boolean;
  /** Heading whose subject is added to a bullet that does not name it (sections only). */
  heading?: string;
  provenance: (sig: Signature) => Provenance;
}

function addSpan(ctx: Context, span: string, src: SpanSource): void {
  const statement = statementReason(span);
  if (statement) {
    ctx.skipped.push({ kind: statement, text: span });
    return;
  }
  const sig = signature(span, ctx.properNouns);
  if (ctx.kept.some((k) => coveredBy(sig, k.sig))) {
    ctx.skipped.push({ kind: "duplicate-in-note", text: span });
    return;
  }
  const substance = substanceReason(span, src.requireSignal);
  if (substance) {
    ctx.skipped.push({ kind: substance, text: span });
    return;
  }
  const text = cleanFactText(span, ctx.sides.names);
  ctx.kept.push({
    sig,
    candidate: {
      text: src.heading === undefined ? text : withHeadingTopic(text, src.heading, ctx.properNouns),
      provenance: src.provenance(sig),
      source: ctx.note.sourceId,
      asOf: ctx.note.decidedAt ?? ctx.note.date,
      origin: { ...src.origin, quote: src.quote },
    },
  });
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
      for (const sentence of splitSentences(item)) {
        for (const clause of splitClauses(sentence)) {
          addSpan(ctx, clause, {
            origin: { part, label: section.heading },
            quote: sentence,
            requireSignal: false,
            ...(part === "section" ? { heading: section.heading } : {}),
            provenance: (sig) => (part === "private" ? "stated" : sectionProvenance(clause, sig, ctx.turns, ctx.sides)),
          });
        }
      }
    });
  }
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
    for (const sentence of splitSentences(turn.text)) {
      for (const clause of splitClauses(sentence)) {
        addSpan(ctx, clause, {
          origin: { part: "transcript", label },
          quote: sentence,
          requireSignal: true,
          provenance: () => provenance,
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
    const ctx: Context = {
      note,
      sides,
      properNouns,
      turns: note.transcript.map((turn) => ({ turn, sig: signature(turn.text, properNouns) })),
      kept: [],
      skipped: [],
    };
    addSections(ctx, note.sections, "section");
    addSections(ctx, note.privateNotes, "private");
    addTranscript(ctx);
    return Promise.resolve({ candidates: ctx.kept.map((k) => k.candidate), skipped: ctx.skipped });
  }
}
