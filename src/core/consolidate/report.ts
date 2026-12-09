// Plain-English pull request body for a consolidation run. Written for the founder who reviews it,
// not for an engineer: what was found, where, and what the pull request does about it.
import type { ConsolidationReport, DuplicateMethod, DuplicatePair, LineRef, ProposedChange } from "./types.ts";

const MONTHS = [
  "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
];
const MAX_TEXT = 140;
/** Past-review items are listed per file, this many lines each, then counted. */
const STALE_LINES_PER_FILE = 5;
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
  /** The loosest pair in the cluster. */
  similarity: number;
  methods: Set<DuplicateMethod>;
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
    return {
      members: sorted,
      keep,
      similarity: Math.min(...group.map((p) => p.similarity)),
      methods: new Set(group.map((p) => p.method)),
    };
  });
}

function capped<T>(items: T[], render: (item: T, n: number) => string[]): string[] {
  const out = items.slice(0, MAX_ITEMS).flatMap((item, i) => render(item, i + 1));
  if (items.length > MAX_ITEMS) out.push("", `...and ${items.length - MAX_ITEMS} more, not listed here.`);
  return out;
}

export function renderReport(report: ConsolidationReport, changes: ProposedChange[]): string {
  const edited = changes.reduce((n, c) => n + c.edits.length, 0);
  const lines: string[] = [`# Memory tidy-up, ${longDate(report.stats.today)}`, ""];
  const clusters = duplicateClusters(report.duplicates);
  const found = report.duplicates.length + report.conflicts.length + report.supersedeCandidates.length + report.stale.length;
  lines.push(
    `I checked ${plural(report.stats.files, "file")} and ${plural(report.stats.currentLines, "current fact")} (version ${report.head.slice(0, 7)}).`,
  );
  if (found === 0) {
    lines.push("", "Nothing needs attention. There are no repeated facts, no clashing values and nothing past its review date.");
    return `${lines.join("\n")}\n`;
  }
  lines.push(
    "",
    `- Facts written more than once: ${clusters.length}`,
    `- Facts with two current values: ${report.conflicts.length}`,
    `- Facts that may have been updated: ${report.supersedeCandidates.length}`,
    `- Files and facts past their review date: ${report.stale.length}`,
    "",
    edited === 0
      ? "This pull request changes nothing. Everything below is for you to look at."
      : `This pull request changes ${plural(edited, "line")} in ${plural(changes.length, "file")}. Repeated lines are removed (the git history keeps them) and replaced values are closed rather than deleted. Every change is listed below, and anything not marked as changed is left for you.`,
  );

  if (report.duplicates.length > 0) {
    lines.push("", "## Duplicates", "", "These lines say the same thing more than once. Keeping the best one is usually enough.", "");
    lines.push(
      ...capped(clusters, (c, n) => {
        const how = c.methods.has("dense") && c.methods.size === 1 ? "similar in meaning" : "similar wording";
        return [
          `${n}. ${plural(c.members.length, "copy", "copies")} of one fact (${percent(c.similarity)} similar at the loosest, ${how})`,
          `   - Keeping ${where(c.keep)}: ${quote(c.keep.text)}`,
          ...c.members
            .filter((m) => m !== c.keep)
            .map((m) => {
              const done = outcome(changes, m);
              return `   - ${where(m)}: ${quote(m.text)} (this pull request: ${done ?? "no change, because the wording differs enough that you should decide"})`;
            }),
        ];
      }),
    );
  }

  if (report.conflicts.length > 0) {
    lines.push("", "## Conflicts", "", "These facts share a topic key but have more than one current value, so an agent could pick the wrong one.", "");
    lines.push(
      ...capped(report.conflicts, (c, n) => {
        const acrossFiles = new Set(c.lines.map((l) => l.path)).size > 1;
        const done = c.lines.map((l) => outcome(changes, l)).filter((x): x is string => x !== undefined);
        return [
          `${n}. Topic ${quote(c.key)}`,
          ...c.lines.map((l) => `   - ${where(l)}${l.at ? ` (${longDate(l.at)})` : ""}: ${quote(l.text)}`),
          `   - This pull request: ${
            done.length > 0
              ? "the older lines are closed as of today and point to the newest one."
              : acrossFiles
                ? "no change. The lines are in different files, so you should choose where the fact belongs."
                : "no change. There is no single newest line to keep, so you should choose."
          }`,
        ];
      }),
    );
  }

  if (report.supersedeCandidates.length > 0) {
    lines.push("", "## Possible updates", "", "These pairs look like the same fact with a new number or date. The newer line may have replaced the older one, but both are still current.", "");
    lines.push(
      ...capped(report.supersedeCandidates, (s, n) => [
        `${n}. ${where(s.older)} (older) and ${where(s.newer)} (newer)`,
        `   - Older: ${quote(s.older.text)}`,
        `   - Newer: ${quote(s.newer.text)}`,
        "   - This pull request: no change. If the newer line replaces the older one, ask your agent to supersede it so the history is kept.",
      ]),
    );
  }

  if (report.stale.length > 0) {
    lines.push("", "## Past review", "", "These have not been looked at for a while and may no longer be true. This pull request never changes them.", "");
    const byFile = new Map<string, typeof report.stale>();
    for (const s of report.stale) byFile.set(s.ref.path, [...(byFile.get(s.ref.path) ?? []), s]);
    for (const [path, items] of byFile) {
      const file = items.find((i) => i.ref.lineId === "file");
      const factLines = items.filter((i) => i.ref.lineId !== "file");
      lines.push(`- \`${path}\`${file ? `: ${file.reason}` : ""}`);
      for (const s of factLines.slice(0, STALE_LINES_PER_FILE)) lines.push(`  - ${where(s.ref)} ${quote(s.ref.text)}: ${s.reason}`);
      if (factLines.length > STALE_LINES_PER_FILE) lines.push(`  - ...and ${factLines.length - STALE_LINES_PER_FILE} more lines in this file.`);
    }
  }

  lines.push("", "---", "", `Made by \`mcp-commonplace consolidate\` on ${longDate(report.stats.today)}. No AI model was used: every finding comes from comparing the text.`);
  return `${lines.join("\n")}\n`;
}
