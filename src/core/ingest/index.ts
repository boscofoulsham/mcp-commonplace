// Ingest (DESIGN 7.11): one note in, a reviewable change set out. parse -> extract -> match -> plan.
// Nothing here writes: the CLI turns the change set into a branch or pull request with applyEdits.
// Runtime-agnostic: no Node or Workers imports.
import { parseMemoryFile } from "../format.ts";
import { scanPrivacy } from "../privacy.ts";
import type { RetrievalDeps, Snapshot } from "../types.ts";
import { DeterministicExtractor } from "./extract.ts";
import { INBOX_PATH, matchCandidates } from "./match.ts";
import { parseNote } from "./parse.ts";
import { withOwner } from "./parse-transcript.ts";
import { planChanges } from "./plan.ts";
import type { ChangeSet, Extractor, Match, Skipped } from "./types.ts";

export { matchCandidates, INBOX_PATH, shortDate, type MatchOptions } from "./match.ts";
export { applyEdits, assertEditInvariant, planChanges, type AppliedFile, type PlanOptions } from "./plan.ts";
export { renderIngestReport, type ReportMode } from "./report.ts";
export type * from "./types.ts";

/** by: label on lines ingest writes when the caller names no client. */
export const DEFAULT_ACTOR = "ingest";

export interface IngestOptions {
  now: Date;
  deps?: RetrievalDeps;
  /** Default: the DeterministicExtractor. */
  extractor?: Extractor;
  /** Client label for by: on new lines (default DEFAULT_ACTOR). */
  actor?: string;
}

/** The file a match would touch, for the privacy rules that depend on it (people/ is stricter on health data). */
function pathOf(m: Match): string {
  return m.memory?.path ?? m.targetPath ?? INBOX_PATH;
}

/**
 * The extractor already drops what the privacy filter refuses; this is the second line of defence,
 * run with the real target path. A refused match is removed whole (so its text appears nowhere in
 * the report) and listed as skipped with a redacted excerpt only.
 */
function screenPrivacy(matches: Match[]): { kept: Match[]; refused: Skipped[] } {
  const kept: Match[] = [];
  const refused: Skipped[] = [];
  for (const m of matches) {
    const findings = scanPrivacy(`${m.candidate.text}\n${m.candidate.origin.quote}`, { path: pathOf(m) });
    if (findings.length === 0) kept.push(m);
    else refused.push({ text: `${findings[0]!.category}: ${findings[0]!.excerpt}`, kind: "privacy" });
  }
  return { kept, refused };
}

/**
 * The memory owner's full name: the first alias of profile.md written as two or more capitalised words
 * ("Alex Example"). Undefined when memory has no profile or it names no one.
 */
export function memoryOwner(snapshot: Snapshot): string | undefined {
  const profile = snapshot.files.find((f) => f.path === "profile.md");
  if (!profile) return undefined;
  let aliases: string[];
  try {
    aliases = parseMemoryFile(profile.content).frontmatter.aliases;
  } catch {
    return undefined;
  }
  return aliases.find((a) => /^\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*)+$/u.test(a.trim()))?.trim();
}

/** Reads one note and proposes what memory should learn from it, as of `now`. Throws INVALID_FORMAT for unreadable notes. */
export async function ingestNote(input: { text: string; fileName: string }, snapshot: Snapshot, opts: IngestOptions): Promise<ChangeSet> {
  const parsed = parseNote(input.text, input.fileName, { now: opts.now });
  // A note that does not say whose it is, but has the memory's owner in it by name, is the owner's.
  const owner = memoryOwner(snapshot);
  const note = owner ? withOwner(parsed, owner) : parsed;
  const extractor = opts.extractor ?? new DeterministicExtractor();
  const { candidates, skipped } = await extractor.extract(note);
  const matched = await matchCandidates(candidates, snapshot, { now: opts.now, ...(opts.deps ? { deps: opts.deps } : {}) });
  const { kept, refused } = screenPrivacy(matched);
  const { edits, needsReview } = planChanges(kept, snapshot, { now: opts.now, actor: opts.actor ?? DEFAULT_ACTOR });
  return {
    note: { format: note.format, sourceId: note.sourceId, title: note.title, date: note.date },
    matches: kept,
    skipped: [...skipped, ...refused],
    edits,
    needsReview,
  };
}
