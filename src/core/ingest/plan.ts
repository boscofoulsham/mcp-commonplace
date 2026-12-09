// Ingest planner (DESIGN 7.11, step 4): turns matches into the only two edits ingest may make,
// appends and supersedes, and applies them to file contents with the same text the memory tools
// write. Nothing is deleted and no existing line is rewritten except to close it in a supersede;
// applyEdits checks that on every file before returning it. A wrong supersede hides a true fact and
// a junk append pollutes memory, so whatever is unsure or protected goes to needsReview instead.
// Runtime-agnostic: no Node or Workers imports.
import {
  bodyStartLine,
  computeLineId,
  factKey,
  formatFactLine,
  parseFactLine,
  parseMemoryFile,
  validateBody,
  type FactMeta,
} from "../format.ts";
import { normalisePath } from "../paths.ts";
import { isoDay } from "../temporal.ts";
import { LIMITS, MemoryError, type FactLine, type ParsedMemoryFile, type Snapshot } from "../types.ts";
import { hasDurableSignal, hasLastingValue, isOpinion } from "./extract-rules.ts";
import { INBOX_PATH } from "./match.ts";
import type { Candidate, ChangeSet, Match, ProposedEdit } from "./types.ts";

const BUG_HINT = "This is a bug in ingest, not in your memory: nothing was written. Please report it with the note that caused it.";

export interface PlanOptions {
  now: Date;
  /** Client label written as by: on every new line, e.g. "ingest". */
  actor: string;
}

/** One line of text: whitespace (including line breaks) collapsed. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * The day a new line starts: the day the fact says it takes effect, else the note's date when that
 * is earlier than today (the fact was true before it was written down), else none (today, from at:).
 */
function startOf(c: Candidate, today: string): string | undefined {
  if (c.effectiveFrom) return c.effectiveFrom;
  return c.asOf < today ? c.asOf : undefined;
}

/** The new fact line for a candidate: tag from its provenance, by the actor, at today, from its start and src the note. */
function newLineMeta(c: Candidate, actor: string, today: string): FactMeta & { by: string; at: string } {
  const from = startOf(c, today);
  return { by: actor, at: today, ...(from ? { from } : {}), src: c.source };
}

/**
 * Formats a line and checks it parses back to exactly what was meant. A candidate whose text holds
 * markup that would read as metadata ("<!-- until:... -->") or that is too long fails here and goes
 * to a human instead of into memory.
 */
function buildLine(text: string, c: Candidate, meta: FactMeta & { by: string; at: string }): string | null {
  if (text === "") return null;
  const line = formatFactLine(text, c.provenance, meta);
  if (line.length > LIMITS.maxLineChars) return null;
  const back = parseFactLine(line, 1);
  const ok =
    back !== null &&
    back.text === text &&
    back.tag === c.provenance &&
    back.by === meta.by &&
    back.at === meta.at &&
    back.from === meta.from &&
    back.source === meta.src &&
    !back.key &&
    !back.until &&
    !back.supersedes &&
    !back.supersededBy;
  if (!ok) return null;
  try {
    validateBody(line);
  } catch {
    return null;
  }
  return line;
}

function withReason(m: Match, extra: string): Match {
  return { ...m, reason: `${m.reason} ${extra}` };
}

const UNWRITABLE = "It could not be written as one clean memory line (it is too long or holds markup), so it is left for you.";

// ---------------------------------------------------------------------------
// What ingest never edits by itself
// ---------------------------------------------------------------------------

/**
 * Rules about who may do or approve what ("Alex is the final approver for any hire above ...",
 * "Agents must ask before sending any email"): a note is not the place to change them, so a person does.
 */
const AUTHORITY =
  /\b(?:approv(?:er|ers|al|als|e|es)\b|permission|permitted|authori[sz]|authority|access (?:to|rights?)\b|allowed to|(?:must|may|can) (?:not )?(?:ask|send|merge|spend|sign|approve)\b|without (?:asking|approval|review|(?:his|her|their) say-so)|say-so|must be (?:reviewed|approved|signed off) by|admin rights)/i;

/** preferences.md (the owner's, or a project's) says how agents should work; only its owner changes it. */
function isPreferencesFile(path: string): boolean {
  return path === "preferences.md" || path.endsWith("/preferences.md");
}

/**
 * Why a planned edit must go to a person instead, or undefined when it may be proposed. `old` is the
 * line a supersede would close. Every rule here is about what is at stake, not how sure the match is.
 */
function protectedReason(m: Match, path: string, old?: FactLine): string | undefined {
  if (isPreferencesFile(path)) return `${path} holds how agents should work; ingest never changes it, so decide by hand.`;
  if (old && path === "profile.md") return "profile.md is who the owner is; ingest never replaces a line there, so decide by hand.";
  if (AUTHORITY.test(m.candidate.text) || (old && AUTHORITY.test(old.text))) {
    return "It is about who may do or approve something; ingest never changes such rules, so decide by hand.";
  }
  return undefined;
}

/**
 * Why a fact should not be edited in by itself because of where the note says it, or undefined. A
 * decision note's background explains a decision rather than making one; a second-hand report is for
 * a person to check. Both may be true and are listed, but ingest does not write them.
 */
function basisReason(c: Candidate): string | undefined {
  if (c.basis === "background") return "It comes from the note's background, not its decision, so it is left for you.";
  // The matcher's reason already says the note passes it on second hand; this says what follows.
  if (c.secondHand) return "A person should check what is passed on second hand before it is filed.";
  return undefined;
}

/**
 * Why a new fact may not be appended to the file the matcher chose, or undefined. The file must be
 * chosen by more than a common word ("hiring"); a sentence from a conversation or from running prose
 * must also give a lasting value (a number, an amount or a date), since talk and prose carry much
 * passing detail that a summary bullet would have left out.
 */
function appendReason(m: Match, path: string): string | undefined {
  if (m.targetBy === "word") return `It was matched to ${path} only by a common word, so a person should choose the file.`;
  const loose = m.candidate.basis === "conversation" || m.candidate.basis === "prose";
  if (loose && !hasLastingValue(ownWords(m.candidate))) {
    return `It comes from ${m.candidate.basis === "conversation" ? "the conversation" : "running text"} and gives no number, amount or date, so add it to ${path} by hand if it is worth keeping.`;
  }
  return undefined;
}

/** The candidate's own words, without a heading or release name the extractor put in front. */
function ownWords(c: Candidate): string {
  return c.topic && c.text.startsWith(`${c.topic}: `) ? c.text.slice(c.topic.length + 2) : c.text;
}

/**
 * Parses a file the plan would edit, strictly: frontmatter that does not parse would be lost or
 * rewritten, so such a file is never edited. Null when the file is missing or unreadable.
 */
function readStrict(snapshot: Snapshot, path: string): ParsedMemoryFile | null {
  const file = snapshot.files.find((f) => f.path === path);
  if (!file) return null;
  try {
    return parseMemoryFile(file.content, { strict: true });
  } catch {
    return null;
  }
}

/**
 * Edits for a set of matches. Duplicates make no edit; contradictions go to needsReview; an update
 * becomes a supersede of the memory line it names; a new fact becomes an append to its target file.
 * Anything held by the matcher, anything protectedReason names, a closed old line, a file whose
 * frontmatter does not parse, a new fact with no file that fits or no value, date or decision in it:
 * all go to needsReview with the reason, and nothing is edited.
 * Two updates to the same memory line: the one from the newest note date is proposed and the others
 * go to needsReview. The same fact text proposed twice is written once.
 */
export function planChanges(matches: Match[], snapshot: Snapshot, opts: PlanOptions): Pick<ChangeSet, "edits" | "needsReview"> {
  const today = isoDay(opts.now);
  const edits: ProposedEdit[] = [];
  const needsReview: Match[] = [];

  // The update that wins each memory line: newest note date, then the surer match, then the first.
  const winners = new Map<string, Match>();
  for (const m of matches) {
    if (m.class !== "update" || !m.memory) continue;
    const key = `${m.memory.path}#${m.memory.lineId}`;
    const have = winners.get(key);
    if (!have || m.candidate.asOf > have.candidate.asOf || (m.candidate.asOf === have.candidate.asOf && m.confidence > have.confidence)) {
      winners.set(key, m);
    }
  }

  const parsedByPath = new Map<string, ParsedMemoryFile | null>();
  const parsedOf = (path: string): ParsedMemoryFile | null => {
    if (!parsedByPath.has(path)) parsedByPath.set(path, readStrict(snapshot, path));
    return parsedByPath.get(path) ?? null;
  };
  const unreadable = (path: string): string =>
    snapshot.files.some((f) => f.path === path)
      ? `The frontmatter of ${path} does not parse, so the file is not edited; fix it and run ingest again.`
      : `${path} does not exist, and ingest never creates files.`;

  const written = new Set<string>();
  for (const m of matches) {
    const c = m.candidate;
    const text = oneLine(c.text);
    if (m.class === "duplicate") continue;
    if (m.class === "contradiction") {
      needsReview.push(m);
      continue;
    }
    if (m.hold) {
      needsReview.push(withReason(m, m.hold));
      continue;
    }
    if (written.has(factKey(text))) continue;
    const basis = basisReason(c);
    if (basis) {
      needsReview.push(withReason(m, basis));
      continue;
    }

    if (m.class === "update") {
      const ref = m.memory;
      if (!ref) {
        needsReview.push(withReason(m, "The memory line it updates is missing, so nothing is changed."));
        continue;
      }
      const winner = winners.get(`${ref.path}#${ref.lineId}`);
      if (winner !== m) {
        needsReview.push(
          withReason(m, `Another fact from this note (dated ${winner?.candidate.asOf ?? "later"}) also updates this line; only that one is proposed.`),
        );
        continue;
      }
      const parsed = parsedOf(ref.path);
      if (!parsed) {
        needsReview.push(withReason(m, unreadable(ref.path)));
        continue;
      }
      const old = parsed.facts.find((f) => f.id === ref.lineId);
      // A line already closed, or set to close by an earlier supersede, has a successor: replacing it again would fork the chain.
      if (!old || old.until || old.supersededBy || !old.tag) {
        needsReview.push(withReason(m, "The memory line is gone, already closed or has no provenance tag, so nothing is changed."));
        continue;
      }
      const stop = protectedReason(m, ref.path, old);
      if (stop) {
        needsReview.push(withReason(m, stop));
        continue;
      }
      // The line as memory_supersede takes it (new_line): from is the day the fact takes effect, else
      // the note's date, so the old value ends that day; applyEdits adds the key and supersedes link.
      const line = buildLine(text, c, { by: opts.actor, at: today, from: c.effectiveFrom ?? c.asOf, src: c.source });
      if (!line) {
        needsReview.push(withReason(m, UNWRITABLE));
        continue;
      }
      // memory_supersede refuses a new line whose id the file already has (the same text written today).
      const newId = computeLineId(text, today);
      if (parsed.facts.some((f) => f.id === newId || f.id.startsWith(`${newId}-`))) {
        needsReview.push(withReason(m, "Memory already has this exact line written today, so nothing is changed."));
        continue;
      }
      edits.push({ kind: "supersede", path: ref.path, oldLineId: ref.lineId, line, candidate: c });
      written.add(factKey(text));
      continue;
    }

    // new
    const path = m.targetPath;
    if (!path || path === INBOX_PATH) {
      needsReview.push(withReason(m, "Ingest never files a fact that fits no file, so it is left for you."));
      continue;
    }
    if (!parsedOf(path)) {
      needsReview.push(withReason(m, unreadable(path)));
      continue;
    }
    const stop = protectedReason(m, path);
    if (stop) {
      needsReview.push(withReason(m, stop));
      continue;
    }
    if (isOpinion(ownWords(c))) {
      needsReview.push(withReason(m, `It is an opinion or a preference, which a person should file; it was proposed for ${path}.`));
      continue;
    }
    // A new line needs a lasting value, date or decision; "The onboarding screens were rebuilt again" may be passing detail.
    if (!hasDurableSignal(ownWords(c))) {
      needsReview.push(withReason(m, `It gives no number, date or decision, so it may be passing detail; add it to ${path} by hand if it is worth keeping.`));
      continue;
    }
    const weak = appendReason(m, path);
    if (weak) {
      needsReview.push(withReason(m, weak));
      continue;
    }
    const line = buildLine(text, c, newLineMeta(c, opts.actor, today));
    if (!line) {
      needsReview.push(withReason(m, UNWRITABLE));
      continue;
    }
    edits.push({ kind: "append", path, line, candidate: c });
    written.add(factKey(text));
  }
  return { edits, needsReview };
}

// ---------------------------------------------------------------------------
// Applying edits: the body is edited as text and the frontmatter is left as written, apart from
// the updated: date and the sources: list, so comments, quoting and key order survive.
// ---------------------------------------------------------------------------

const HISTORY_HEADING = /^\s{0,3}#{1,6}\s+history\s*#*\s*$/i;

/** Inserts new fact lines at the end of the main content, before a "## History" section if there is one (as memory_append does). */
function insertFacts(content: string, newLines: string[]): string {
  const start = bodyStartLine(content) - 1;
  const lines = content.replace(/\s+$/, "").split("\n");
  const hist = lines.findIndex((l, i) => i >= start && HISTORY_HEADING.test(l));
  if (hist === -1) return `${[...lines, ...newLines].join("\n")}\n`;
  const before = lines.slice(0, hist);
  while (before.length > start && (before[before.length - 1] ?? "").trim() === "") before.pop();
  return `${[...before, ...newLines, "", ...lines.slice(hist)].join("\n")}\n`;
}

/** Quotes a sources entry only when YAML would read it as something else. */
function yamlItem(value: string): string {
  return /^[A-Za-z0-9][\w.@/-]*$/.test(value) ? value : JSON.stringify(value);
}

/**
 * Sets updated: to today and adds the writers to sources:, editing only those lines of the
 * frontmatter text. sources: written as a one-line [a, b] list or as a "- a" block is extended;
 * written any other way it is left alone (the list is never rewritten). A file without frontmatter is left as it is.
 */
function stampFrontmatter(content: string, today: string, writers: string[]): string {
  const end = bodyStartLine(content) - 2; // index of the closing "---"
  if (end < 1) return content;
  const lines = content.split("\n");
  const head = lines.slice(1, end);
  const have = parseMemoryFile(content).frontmatter.sources;
  const missing = [...new Set(writers)].filter((w) => w && !have.includes(w));

  const updated = head.findIndex((l) => /^updated:/.test(l));
  if (updated >= 0) head[updated] = head[updated]!.replace(/^updated:\s*(?:[^#\s][^#]*?)?(\s+#.*)?$/, (_, comment: string | undefined) => `updated: ${today}${comment ?? ""}`);
  else head.push(`updated: ${today}`);

  if (missing.length > 0) {
    const at = head.findIndex((l) => /^sources:/.test(l));
    const flow = at >= 0 ? /^sources:\s*\[(.*)\]\s*(#.*)?$/.exec(head[at]!) : null;
    if (at < 0) {
      head.push(`sources: [${missing.map(yamlItem).join(", ")}]`);
    } else if (flow) {
      const items = (flow[1] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      head[at] = `sources: [${[...items, ...missing.map(yamlItem)].join(", ")}]${flow[2] ? ` ${flow[2]}` : ""}`;
    } else if (/^sources:\s*(#.*)?$/.test(head[at]!)) {
      let last = at;
      while (/^\s*-\s/.test(head[last + 1] ?? "")) last++;
      const indent = last > at ? (/^(\s*)-/.exec(head[last]!)?.[1] ?? "") : "  ";
      head.splice(last + 1, 0, ...missing.map((w) => `${indent}- ${yamlItem(w)}`));
    }
  }
  return [lines[0]!, ...head, ...lines.slice(end)].join("\n");
}

function bug(message: string, details: Record<string, unknown>): MemoryError {
  return new MemoryError("INVALID_FORMAT", message, { hint: BUG_HINT, details });
}

/**
 * Closes `oldLineId` and inserts the new line directly after it, with the text memory_supersede
 * writes: the old line keeps by, at, an explicit id, key, from, supersedes and src and gains
 * until:<from> superseded_by:<new id>; the new line gets the old key, from and supersedes:<old id>.
 * One difference: memory_supersede currently drops src: from both lines, and this keeps it.
 */
function supersedeIn(path: string, content: string, edit: Extract<ProposedEdit, { kind: "supersede" }>, actor: string, today: string): { content: string; by: string } {
  const parsed = parseMemoryFile(content);
  const old = parsed.facts.find((f) => f.id === edit.oldLineId);
  if (!old) {
    throw new MemoryError("NOT_FOUND", `${path} has no line ${edit.oldLineId} to supersede.`, {
      hint: "Memory changed since the note was matched. Run ingest again on the current memory.",
      details: { path, line_id: edit.oldLineId },
    });
  }
  if (old.until || old.supersededBy || !old.tag) {
    throw new MemoryError("INVALID_FORMAT", `${path}: ${old.id} is already closed or has no provenance tag, so it cannot be superseded.`, {
      hint: "Memory changed since the note was matched. Run ingest again on the current memory.",
      details: { path, line_id: old.id },
    });
  }
  const next = parseFactLine(edit.line, 1);
  if (!next?.tag || next.until || next.supersededBy) throw bug(`${path}: the new line for ${old.id} is not a plain tagged fact.`, { path });
  const at = next.at ?? today;
  const by = next.by ?? actor;
  const from = next.from ?? at;
  const oldStart = old.from ?? old.at;
  if (oldStart && from <= oldStart) throw bug(`${path}: the new line for ${old.id} starts on ${from}, not after the old line (${oldStart}).`, { path });
  const newKey = old.key ?? next.key;
  const newId = computeLineId(next.text, at);
  const explicitId = parseFactLine(old.raw, old.line)?.id;
  const keepId = explicitId && explicitId !== computeLineId(old.text, old.at) ? explicitId : undefined;
  const indent = /^\s*/.exec(old.raw)?.[0] ?? "";
  const closed =
    indent +
    formatFactLine(old.text, old.tag, {
      by: old.by ?? "",
      at: old.at ?? "",
      ...(keepId ? { id: keepId } : {}),
      ...(newKey ? { key: newKey } : {}),
      ...(old.from ? { from: old.from } : {}),
      until: from,
      ...(old.supersedes ? { supersedes: old.supersedes } : {}),
      superseded_by: newId,
      ...(old.source ? { src: old.source } : {}),
    });
  const replacement =
    indent +
    formatFactLine(next.text, next.tag, {
      by,
      at,
      ...(newKey ? { key: newKey } : {}),
      from,
      supersedes: old.id,
      ...(next.source ? { src: next.source } : {}),
    });
  const lines = content.split("\n");
  lines.splice(old.line - 1, 1, closed, replacement);
  return { content: lines.join("\n"), by };
}

export interface AppliedFile {
  path: string;
  before: string;
  after: string;
}

/**
 * The new contents of every file the edits touch, in the order the files first appear. Supersedes
 * close the old line and insert the new one directly after it; appends go at the end of the main
 * content, before a History section. Only files that exist and whose frontmatter parses are
 * edited; the frontmatter text is kept, with updated: set to today and the writers added to
 * sources:, as the memory tools do. Every result is re-parsed, validated and checked against
 * assertEditInvariant; any failure throws and nothing is returned.
 */
export function applyEdits(snapshot: Snapshot, edits: ProposedEdit[], opts: { now: Date; actor?: string }): AppliedFile[] {
  const today = isoDay(opts.now);
  const original = new Map(snapshot.files.map((f) => [f.path, f.content.replace(/\r\n/g, "\n")]));
  const current = new Map<string, string>();
  const writers = new Map<string, Set<string>>();
  const order: string[] = [];

  for (const edit of edits) {
    const path = normalisePath(edit.path);
    if (path !== edit.path) throw bug(`Edit path ${edit.path} is not in canonical form.`, { path: edit.path });
    if (!current.has(path)) {
      const before = original.get(path);
      if (before === undefined) throw new MemoryError("NOT_FOUND", `${path} does not exist, and ingest never creates files.`, { details: { path } });
      // Throws INVALID_FORMAT when the frontmatter does not parse: such a file would lose it.
      parseMemoryFile(before, { strict: true });
      order.push(path);
      current.set(path, before);
    }
    const content = current.get(path)!;
    let by: string;
    if (edit.kind === "supersede") {
      const done = supersedeIn(path, content, edit, opts.actor ?? "", today);
      current.set(path, done.content);
      by = done.by;
    } else {
      const fact = parseFactLine(edit.line, 1);
      if (!fact?.tag || fact.until || fact.supersededBy || fact.supersedes) throw bug(`${path}: an appended line is not a plain tagged fact.`, { path });
      current.set(path, insertFacts(content, [edit.line]));
      by = fact.by ?? opts.actor ?? "";
    }
    const set = writers.get(path) ?? new Set<string>();
    set.add(by);
    writers.set(path, set);
  }

  return order.map((path) => {
    const after = stampFrontmatter(current.get(path)!, today, [...(opts.actor ? [opts.actor] : []), ...(writers.get(path) ?? [])]);
    const before = original.get(path)!;
    if (new TextEncoder().encode(after).length > LIMITS.maxFileBytes) {
      throw new MemoryError("TOO_LARGE", `${path} would be larger than ${LIMITS.maxFileBytes} bytes after these edits.`, {
        hint: "Split the file before ingesting more notes into it.",
        details: { path },
      });
    }
    const check = parseMemoryFile(after, { strict: true });
    validateBody(check.body, bodyStartLine(after) - 1);
    assertEditInvariant(path, before, after);
    return { path, before, after };
  });
}

/**
 * The ingest invariant for one file. Throws INVALID_FORMAT unless:
 * - every fact line of `before` is in `after` with the same id and text (nothing deleted or reworded);
 * - each such line is byte-identical, or was open and is now closed by a valid supersede: only
 *   until and superseded_by added, a new successor that points back with supersedes, starts on the
 *   until date and keeps the key;
 * - every other non-blank body line (headings, prose) is still there;
 * - lines that are new carry no until or superseded_by (nothing new is born closed);
 * - the frontmatter parses before and after, and its text is unchanged apart from the updated: line
 *   and the sources: entry, whose list may only grow.
 * So every line live before is still live, or replaced through a supersede chain.
 */
export function assertEditInvariant(path: string, before: string, after: string): void {
  const fail = (message: string, details: Record<string, unknown>): MemoryError => bug(`${path}: ${message}`, { path, ...details });
  let old: ParsedMemoryFile;
  let next: ParsedMemoryFile;
  try {
    old = parseMemoryFile(before, { strict: true });
    next = parseMemoryFile(after, { strict: true });
  } catch {
    throw fail("the frontmatter does not parse, so the file may not be edited.", {});
  }
  const kept = (text: string): string[] => frontmatterLines(text).filter((l) => !l.stamp).map((l) => l.text);
  const [was, now] = [kept(before), kept(after)];
  if (was.length !== now.length || was.some((l, i) => l !== now[i])) throw fail("the frontmatter would change beyond updated and sources.", {});
  if (old.frontmatter.sources.some((s) => !next.frontmatter.sources.includes(s))) throw fail("a source would be removed from the frontmatter.", {});
  const oldIds = new Set(old.facts.map((f) => f.id));
  const byId = new Map(next.facts.map((f) => [f.id, f]));

  for (const f of old.facts) {
    const g = byId.get(f.id);
    if (!g || factKey(g.text) !== factKey(f.text)) throw fail(`line ${f.id} (${f.line}) would be deleted or reworded.`, { line_id: f.id });
    if (g.raw === f.raw) continue;
    const same = (["tag", "by", "at", "key", "from", "supersedes", "source"] as const).every((k) => g[k] === f[k]);
    const closedNow = !f.until && !f.supersededBy && Boolean(g.until) && Boolean(g.supersededBy);
    const succ = g.supersededBy ? byId.get(g.supersededBy) : undefined;
    const chain = succ !== undefined && !oldIds.has(succ.id) && succ.supersedes === f.id && succ.from === g.until && (f.key === undefined || succ.key === f.key);
    if (!same || !closedNow || !chain) throw fail(`line ${f.id} (${f.line}) would change other than by a valid supersede.`, { line_id: f.id });
  }

  for (const g of next.facts) {
    if (!oldIds.has(g.id) && (g.until || g.supersededBy)) throw fail(`new line ${g.id} (${g.line}) would be written already closed.`, { line_id: g.id });
  }

  const factLines = new Set(old.facts.map((f) => f.line));
  const start = bodyStartLine(before.replace(/\r\n/g, "\n"));
  const left = new Map<string, number>();
  for (const l of next.body.split("\n")) left.set(l.trim(), (left.get(l.trim()) ?? 0) + 1);
  old.body.split("\n").forEach((l, i) => {
    if (l.trim() === "" || factLines.has(start + i)) return;
    const n = left.get(l.trim()) ?? 0;
    if (n === 0) throw fail(`line ${start + i} would be deleted or changed.`, { line: start + i });
    left.set(l.trim(), n - 1);
  });
}

/**
 * The frontmatter's lines, each marked `stamp` when it is the updated: line or part of the sources:
 * entry (its key line and any "- item" lines under it): the only lines ingest may change.
 */
function frontmatterLines(text: string): { text: string; stamp: boolean }[] {
  const normal = text.replace(/\r\n/g, "\n");
  const end = bodyStartLine(normal) - 2;
  if (end < 1) return [];
  const out: { text: string; stamp: boolean }[] = [];
  let inSources = false;
  for (const line of normal.split("\n").slice(1, end)) {
    // A top-level key starts a new entry; "- item" lines, indented or not, belong to the key above.
    if (/^[^\s-]/.test(line)) inSources = /^sources:/.test(line);
    out.push({ text: line, stamp: inSources || /^updated:/.test(line) });
  }
  return out;
}
