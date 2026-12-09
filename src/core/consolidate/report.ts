// Plain-English pull request body for a consolidation run. Written for the founder who reviews it,
// not for an engineer: what was found, where, and what the pull request does about it.
import type { ChangePlan, ConsolidationReport, DuplicatePair, LineRef, ProposedChange, StaleItem } from "./types.ts";

const MONTHS = [
  "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
];
const MAX_TEXT = 140;
/** Without --all, the past-review section lists this many items (the oldest) and counts the rest. */
const STALE_SUMMARY_ITEMS = 10;
const MAX_ITEMS = 50;
// Control, zero-width and bidirectional formatting characters, which can hide or reorder text.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = new RegExp("[\\u0000-\\u001f\\u007f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff]", "g");

/** "2026-12-09" as "9 December 2026"; anything else is returned unchanged. */
function longDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month ? `${Number(m[3])} ${month} ${m[1]}` : iso;
}

/**
 * Memory text is untrusted: it is shown in a code span (so Markdown, HTML and @mentions in it do
 * nothing), with control characters removed and long text cut short.
 */
export function quote(text: string): string {
  const clean = text.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  const cut = clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT - 3).trimEnd()}...` : clean;
  return `\`${cut.replace(/`/g, "'")}\``;
}

function where(ref: LineRef): string {
  return ref.lineId === "file" ? `\`${ref.path}\`` : `\`${ref.path}:${ref.line}\``;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function percent(x: number): string {
  return `${Math.round(x * 100)}%`;
}

/** What the pull request does to a line, from the proposed changes. */
function outcome(changes: ProposedChange[], ref: LineRef): string | undefined {
  return changes.find((c) => c.path === ref.path)?.edits.find((e) => e.line === ref.line)?.note;
}

interface DuplicateCluster {
  members: LineRef[];
  keep: LineRef;
  /** The loosest word-for-word match among the pairs, or undefined when the group was found by meaning alone. */
  wording: number | undefined;
}

const refId = (r: LineRef): string => `${r.path}:${r.line}`;

/**
 * Groups duplicate pairs that share a line (A with B, B with C) into one item, so a reader sees
 * "three copies of one fact" and not three overlapping pairs. The line kept is the one that wins
 * every pair it is in, which is the best line of the group.
 */
function duplicateClusters(pairs: DuplicatePair[]): DuplicateCluster[] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const root = find(p);
    parent.set(x, root);
    return root;
  };
  for (const p of pairs) parent.set(find(refId(p.a)), find(refId(p.b)));
  const byRoot = new Map<string, DuplicatePair[]>();
  for (const p of pairs) byRoot.set(find(refId(p.a)), [...(byRoot.get(find(refId(p.a))) ?? []), p]);
  return [...byRoot.values()].map((group) => {
    const members = new Map<string, LineRef>();
    for (const p of group) {
      members.set(refId(p.a), p.a);
      members.set(refId(p.b), p.b);
    }
    const sorted = [...members.values()].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : x.line - y.line));
    const keep =
      sorted.find((m) => group.every((p) => (refId(p.a) !== refId(m) && refId(p.b) !== refId(m)) || refId(p.keep) === refId(m))) ??
      (group[0] as DuplicatePair).keep;
    const lexical = group.filter((p) => p.method !== "dense").map((p) => p.similarity);
    return { members: sorted, keep, wording: lexical.length > 0 ? Math.min(...lexical) : undefined };
  });
}

/** How many "N copies of one fact" groups the report shows. Scripts use it to print the same count as the CLI. */
export function duplicateGroupCount(report: Pick<ConsolidationReport, "duplicates">): number {
  return duplicateClusters(report.duplicates).length;
}

function capped<T>(items: T[], all: boolean, render: (item: T, n: number) => string[]): string[] {
  const shown = all ? items : items.slice(0, MAX_ITEMS);
  const out = shown.flatMap((item, i) => render(item, i + 1));
  if (shown.length < items.length) out.push("", `...and ${items.length - shown.length} more, not listed here (use --all to list everything).`);
  return out;
}

/** The oldest first; file-level entries and undated lines have no date of their own and come last. */
function oldestFirst(items: StaleItem[]): StaleItem[] {
  return [...items].sort((x, y) => (x.ref.at ?? "9999").localeCompare(y.ref.at ?? "9999"));
}

function staleLine(s: StaleItem): string {
  return s.ref.lineId === "file" ? `- ${where(s.ref)}: ${s.reason}` : `- ${where(s.ref)} ${quote(s.ref.text)}: ${s.reason}`;
}

function staleSection(stale: StaleItem[], all: boolean): string[] {
  const fileCount = stale.filter((s) => s.ref.lineId === "file").length;
  const lineCount = stale.length - fileCount;
  const lines = [
    "",
    "## Past review",
    "",
    `${[lineCount > 0 ? plural(lineCount, "fact") : "", fileCount > 0 ? plural(fileCount, "file") : ""].filter(Boolean).join(" and ")} ${stale.length === 1 ? "has" : "have"} not been looked at for a while and may no longer be true. They are never changed automatically.`,
    "",
  ];
  if (!all) {
    lines.push(...oldestFirst(stale).slice(0, STALE_SUMMARY_ITEMS).map(staleLine));
    if (stale.length > STALE_SUMMARY_ITEMS) lines.push("", `...and ${stale.length - STALE_SUMMARY_ITEMS} more (use --all to list every one).`);
    return lines;
  }
  const byFile = new Map<string, StaleItem[]>();
  for (const s of stale) byFile.set(s.ref.path, [...(byFile.get(s.ref.path) ?? []), s]);
  for (const [path, items] of byFile) {
    const file = items.find((i) => i.ref.lineId === "file");
    lines.push(`- \`${path}\`${file ? `: ${file.reason}` : ""}`);
    for (const s of items.filter((i) => i.ref.lineId !== "file")) lines.push(`  ${staleLine(s)}`);
  }
  return lines;
}

export interface RenderOptions {
  /** "dry-run" describes what --apply would do; "pull-request" describes the branch that was made. */
  mode: "dry-run" | "pull-request";
  /** List every item instead of a summary. */
  all?: boolean;
}

/** "as of commit f0f90f0" for a real commit; nothing for a folder that is not a git clone. */
function commitNote(head: string): string {
  return /^[0-9a-f]{7,}$/.test(head) ? ` (as of commit ${head.slice(0, 7)})` : "";
}

/**
 * What the run used a model for, in one or two sentences for the report footer and the commit
 * message. Without --dense nothing is embedded. With it, the embedding model only scores how alike
 * two lines are; every edit is still chosen by fixed rules, and dense-only matches are never edited.
 * The model name comes from the embedder, so it is quoted like memory text.
 */
export function modelNote(embedder: string | null): string {
  if (embedder === null) return "No AI model was used: every finding comes from comparing the text.";
  return `The embedding model ${quote(embedder)} was used only to compare lines for similar meaning, never to write text. Every other finding comes from comparing the text.`;
}

export function renderReport(report: ConsolidationReport, plan: ChangePlan, opts: RenderOptions): string {
  const { changes } = plan;
  const all = opts.all === true;
  const pr = opts.mode === "pull-request";
  // Who does the changing, in the sentence "<who> ...": the branch that exists, or the one --apply would make.
  const who = pr ? "This pull request" : "With --apply";
  const edited = changes.reduce((n, c) => n + c.edits.length, 0);
  const lines: string[] = [`# Memory tidy-up, ${longDate(report.stats.today)}`, ""];
  const clusters = duplicateClusters(report.duplicates);
  const found = report.duplicates.length + report.conflicts.length + report.supersedeCandidates.length + report.stale.length;
  lines.push(
    `I checked ${plural(report.stats.files, "file")} and ${plural(report.stats.currentLines, "current fact")}${commitNote(report.head)}.`,
  );
  if (found === 0) {
    lines.push("", "Nothing needs attention. There are no repeated facts, no clashing values and nothing past its review date.");
    return `${lines.join("\n")}\n`;
  }
  const effect =
    edited > 0
      ? `${pr ? "This pull request changes" : "With --apply, a new branch would change"} ${plural(edited, "line")} in ${plural(changes.length, "file")}. Repeated lines are removed (the git history keeps them) and replaced values are closed rather than deleted. Every change is listed below, and anything not marked as changed is left for you.`
      : pr
        ? "This pull request changes nothing. Everything below is for you to look at."
        : "Nothing here can be changed automatically, so --apply would make no branch. Everything below is for you to look at.";
  lines.push(
    "",
    `- Facts written more than once: ${clusters.length}`,
    `- Facts with two current values: ${report.conflicts.length}`,
    `- Facts that may have been updated: ${report.supersedeCandidates.length}`,
    `- Files and facts past their review date: ${report.stale.length}`,
    "",
    effect,
  );

  if (report.duplicates.length > 0) {
    lines.push("", "## Duplicates", "", "These lines say the same thing more than once. Keeping the best one is usually enough.", "");
    lines.push(
      ...capped(clusters, all, (c, n) => {
        const how =
          c.wording === undefined
            ? "similar in meaning"
            : c.wording >= 0.995
              ? "the same words, ignoring punctuation and filler"
              : `wording at least ${percent(c.wording)} the same`;
        return [
          `${n}. ${plural(c.members.length, "copy", "copies")} of one fact (${how})`,
          `   - Keeping ${where(c.keep)}: ${quote(c.keep.text)}`,
          ...c.members
            .filter((m) => m !== c.keep)
            .map((m) => {
              const done = outcome(changes, m);
              const why = plan.duplicateReasons.get(refId(m))?.text ?? "Left for you to decide.";
              return `   - ${where(m)}: ${quote(m.text)} (${done ? `${who.toLowerCase()}: ${done}` : `no change. ${why}`})`;
            }),
        ];
      }),
    );
  }

  if (report.conflicts.length > 0) {
    lines.push("", "## Conflicts", "", "These facts share a topic key but have more than one current value, so an agent could pick the wrong one.", "");
    lines.push(
      ...capped(report.conflicts, all, (c, n) => {
        const done = c.lines.map((l) => outcome(changes, l)).filter((x): x is string => x !== undefined);
        const why = plan.conflictReasons.get(c.key)?.text ?? "Left for you to decide.";
        return [
          `${n}. Topic ${quote(c.key)}`,
          ...c.lines.map((l) => `   - ${where(l)}${l.at ? ` (${longDate(l.at)})` : ""}: ${quote(l.text)}`),
          `   - ${who}: ${
            done.length > 0
              ? "the older lines are closed on the day the newest line starts, and point to it."
              : `no change. ${why}`
          }`,
        ];
      }),
    );
  }

  if (report.supersedeCandidates.length > 0) {
    lines.push("", "## Possible updates", "", "These pairs look like the same fact with a new number or date. The newer line may have replaced the older one, but both are still current.", "");
    lines.push(
      ...capped(report.supersedeCandidates, all, (s, n) => [
        `${n}. ${where(s.older)} (older) and ${where(s.newer)} (newer)`,
        `   - Older: ${quote(s.older.text)}`,
        `   - Newer: ${quote(s.newer.text)}`,
        `   - ${who}: no change. If the newer line replaces the older one, ask your agent to supersede it so the history is kept.`,
      ]),
    );
  }

  if (report.stale.length > 0) lines.push(...staleSection(report.stale, all));

  lines.push("", "---", "", `Made by \`mcp-commonplace consolidate\` on ${longDate(report.stats.today)}. ${modelNote(report.stats.embedder)}`);
  return `${lines.join("\n")}\n`;
}
