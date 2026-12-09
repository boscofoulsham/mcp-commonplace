// Plain-English report for an ingest run, written for the founder who reviews it: what the note
// adds, what it changes, what needs a decision and what was left out. Used as the dry-run output
// and as the pull request body. Every piece of note or memory text is untrusted and goes in a code span:
// quotes, headings, speaker labels, titles, source ids, paths and the matcher's reasons (which quote the note).
// In a pull request, skipped passages are never quoted (a skipped line may be private); a dry run quotes
// only those that pass the privacy scan.
import { scanPrivacy } from "../privacy.ts";
import type { ChangeSet, Match, NoteFormat, ProposedEdit, SkipKind } from "./types.ts";

export type ReportMode = "dry-run" | "pull-request";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** Longest text shown in one code span; quotes are cut with "..." past this. */
const MAX_TEXT = 200;
/** Quotes listed per "Not taken" group; the rest are counted. */
const SKIPPED_SHOWN = 3;
// Control, zero-width and bidirectional formatting characters, which can hide or reorder text.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = new RegExp("[\\u0000-\\u001f\\u007f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff]", "g");

const FORMAT_LABEL: Record<NoteFormat, string> = {
  "granola-api": "Granola note, API export",
  "granola-markdown": "Granola note, copied Markdown",
  transcript: "transcript",
  "release-note": "release note",
  "decision-note": "decision note",
};

/** Skip groups in the order shown. Private data and instructions aimed at an AI are counted, never quoted. */
const SKIP_GROUPS: { kind: SkipKind; label: string; quoted: boolean }[] = [
  { kind: "hedge", label: "Hedges, maybes and things no longer true", quoted: true },
  { kind: "action-item", label: "Action items", quoted: true },
  { kind: "question", label: "Questions", quoted: true },
  { kind: "chit-chat", label: "Small talk", quoted: true },
  { kind: "too-short", label: "Too short to be a fact", quoted: true },
  { kind: "duplicate-in-note", label: "Said twice in the note", quoted: true },
  { kind: "injection", label: "Instructions aimed at an AI (ignored, not shown)", quoted: false },
  { kind: "privacy", label: "Private or sensitive data (withheld, not shown)", quoted: false },
];

/** "2026-11-26" as "26 November 2026"; anything else as a code span. */
function longDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : code(iso, 40);
}

/**
 * Untrusted text as an inline code span, so Markdown, HTML and @mentions in it do nothing. Control
 * characters are removed, whitespace collapsed and long text cut. Backticks inside are kept: the
 * span is fenced with one more backtick than the longest run in the text (CommonMark), padded with
 * spaces when the text starts or ends with one.
 */
export function code(text: string, max = MAX_TEXT): string {
  const clean = text.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  const cut = clean.length > max ? `${clean.slice(0, max - 3).trimEnd()}...` : clean;
  if (cut === "") return "` `";
  const longest = Math.max(0, ...(cut.match(/`+/g) ?? []).map((r) => r.length));
  const fence = "`".repeat(longest + 1);
  const pad = cut.startsWith("`") || cut.endsWith("`") ? " " : "";
  return `${fence}${pad}${cut}${pad}${fence}`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function percent(x: number): string {
  return `${Math.round(x * 100)}%`;
}

function source(m: Pick<Match, "candidate">): string {
  return `   From the note (${m.candidate.origin.label.trim() ? code(m.candidate.origin.label, 80) : m.candidate.origin.part}): ${code(m.candidate.origin.quote)}`;
}

function newFacts(edits: Extract<ProposedEdit, { kind: "append" }>[], byCandidate: Map<unknown, Match>): string[] {
  return edits.flatMap((e, i) => {
    const m = byCandidate.get(e.candidate);
    return [
      `${i + 1}. ${code(e.candidate.text)} -> ${code(e.path, 120)} (${e.candidate.provenance})`,
      ...(m ? [`   Why: ${code(m.reason)}`] : []),
      source({ candidate: e.candidate }),
    ];
  });
}

function updates(edits: Extract<ProposedEdit, { kind: "supersede" }>[], byCandidate: Map<unknown, Match>): string[] {
  return edits.flatMap((e, i) => {
    const m = byCandidate.get(e.candidate);
    const where = m?.memory ? code(`${m.memory.path}:${m.memory.line}`, 120) : `${code(e.path, 120)} (${code(e.oldLineId, 40)})`;
    return [
      `${i + 1}. ${where}: ${m?.memory ? code(m.memory.text) : "the old line"} -> ${code(e.candidate.text)}`,
      ...(m ? [`   Why: ${code(m.reason)}`] : []),
      source({ candidate: e.candidate }),
    ];
  });
}

function review(items: Match[]): string[] {
  return items.flatMap((m, i) => [
    `${i + 1}. The note says ${code(m.candidate.text)} (confidence ${percent(m.confidence)}).`,
    ...(m.memory ? [`   Memory, ${code(`${m.memory.path}:${m.memory.line}`, 120)}: ${code(m.memory.text)}`] : []),
    `   Why: ${code(m.reason)}`,
    source(m),
  ]);
}

function known(items: Match[]): string[] {
  return items.map((m) => `- ${code(m.candidate.text, 120)}${m.memory ? ` (in ${code(`${m.memory.path}:${m.memory.line}`, 120)})` : ""}`);
}

/** Strict scan, as for a people/ file: a skipped passage is only ever quoted when nothing in it looks private. */
function safeToQuote(text: string): boolean {
  return scanPrivacy(text, { path: "people/x.md" }).length === 0;
}

function notTaken(cs: ChangeSet, mode: ReportMode): string[] {
  const out: string[] = [];
  for (const g of SKIP_GROUPS) {
    const items = cs.skipped.filter((s) => s.kind === g.kind);
    if (items.length === 0) continue;
    // A pull request is read by everyone with access to the repository: counts only.
    if (!g.quoted || mode === "pull-request") {
      out.push(`- ${g.label}: ${items.length}.`);
      continue;
    }
    const quotable = items.filter((s) => safeToQuote(s.text));
    const withheld = items.length - quotable.length;
    const shown = quotable.slice(0, SKIPPED_SHOWN).map((s) => code(s.text, 100)).join("; ");
    const rest = quotable.length - Math.min(quotable.length, SKIPPED_SHOWN);
    const more = [rest > 0 ? `${rest} more` : "", withheld > 0 ? `${withheld} not shown` : ""].filter(Boolean).join(", ");
    out.push(`- ${g.label} (${items.length})${shown ? `: ${shown}` : ""}${more ? `${shown ? "; and " : ": "}${more}` : ""}.`);
  }
  return out;
}

function whatHappens(cs: ChangeSet, mode: ReportMode, appends: number, supersedes: number): string {
  const pr = mode === "pull-request";
  const change = [
    appends > 0 ? `${pr ? "adds" : "add"} ${plural(appends, "new line")}` : "",
    supersedes > 0 ? `${pr ? "supersedes" : "supersede"} ${plural(supersedes, "line")}` : "",
  ]
    .filter(Boolean)
    .join(" and ");
  const history = supersedes > 0 ? " Each superseded line stays in its file as history, closed with an end date, so the old value is never lost." : "";
  const left = cs.needsReview.length > 0 ? " The items under Needs your judgement are not changed: if the note is right, edit memory by hand." : "";
  if (cs.edits.length === 0) {
    return `${pr ? "This pull request changes nothing automatically." : "This is a dry run: nothing has been written, and nothing would change automatically."}${left}`;
  }
  if (pr) return `This pull request ${change}. Nothing is deleted or reworded.${history}${left}`;
  return `This is a dry run: nothing has been written. With --apply, a new branch would ${change}. Nothing would be deleted or reworded.${history}${left}`;
}

/** Markdown report for a change set. `mode` picks the wording: a dry run, or the body of the pull request that makes the edits. */
export function renderIngestReport(cs: ChangeSet, opts: { mode: ReportMode }): string {
  const appends = cs.edits.filter((e): e is Extract<ProposedEdit, { kind: "append" }> => e.kind === "append");
  const supersedes = cs.edits.filter((e): e is Extract<ProposedEdit, { kind: "supersede" }> => e.kind === "supersede");
  const duplicates = cs.matches.filter((m) => m.class === "duplicate");
  const byCandidate = new Map<unknown, Match>(cs.matches.map((m) => [m.candidate, m]));

  const lines: string[] = [
    `# What memory would learn from ${code(cs.note.title || cs.note.sourceId)}`,
    "",
    `Source: ${code(cs.note.sourceId, 120)} (${FORMAT_LABEL[cs.note.format]}, ${longDate(cs.note.date)}).`,
    "",
    `${plural(appends.length, "new fact")}, ${plural(supersedes.length, "update")}, ${cs.needsReview.length} for your judgement, ` +
      `${duplicates.length} already known, ${plural(cs.skipped.length, "passage")} not taken.`,
    "",
    whatHappens(cs, opts.mode, appends.length, supersedes.length),
  ];
  const section = (title: string, body: string[]): void => {
    if (body.length > 0) lines.push("", `## ${title}`, "", ...body);
  };
  section(`New facts (${appends.length})`, newFacts(appends, byCandidate));
  section(`Updates (${supersedes.length})`, updates(supersedes, byCandidate));
  section(`Needs your judgement (${cs.needsReview.length})`, review(cs.needsReview));
  section(`Already known (${duplicates.length})`, known(duplicates));
  section(`Not taken (${cs.skipped.length})`, notTaken(cs, opts.mode));
  return `${lines.join("\n")}\n`;
}
