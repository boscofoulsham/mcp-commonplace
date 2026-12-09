// Ingest planner (DESIGN 7.11, step 4): turns matches into the only two edits ingest may make,
// appends and supersedes, and applies them to file contents with the same text the memory tools
// write. Nothing is deleted and no existing line is rewritten except to close it in a supersede;
// applyEdits checks that on every file before returning it.
// Runtime-agnostic: no Node or Workers imports.
import {
  bodyStartLine,
  computeLineId,
  emptyFrontmatter,
  factKey,
  formatFactLine,
  parseFactLine,
  parseMemoryFile,
  serialiseMemoryFile,
  validateBody,
  type FactMeta,
} from "../format.ts";
import { normalisePath, slugOf } from "../paths.ts";
import { isoDay } from "../temporal.ts";
import { LIMITS, MemoryError, type FactLine, type Frontmatter, type Snapshot } from "../types.ts";
import type { Candidate, ChangeSet, Match, ProposedEdit } from "./types.ts";

/** Description given to a file ingest creates (only topics/inbox.md in practice). */
export const NEW_FILE_DESCRIPTION = "Facts from ingested notes that fitted no existing file; move each one where it belongs.";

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
 * The new fact line for a candidate: tag from its provenance, by the actor, at today, src the note,
 * and from the note's date when that is earlier than today (the fact was true before it was written down).
 */
function newLineMeta(c: Candidate, actor: string, today: string): FactMeta & { by: string; at: string } {
  return { by: actor, at: today, ...(c.asOf < today ? { from: c.asOf } : {}), src: c.source };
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

/**
 * Edits for a set of matches. Duplicates make no edit; contradictions go to needsReview; an update
 * becomes a supersede of the memory line it names; a new fact becomes an append to its target file.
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

  const factsByPath = new Map<string, FactLine[]>();
  const factsOf = (path: string): FactLine[] => {
    let facts = factsByPath.get(path);
    if (!facts) {
      const file = snapshot.files.find((f) => f.path === path);
      facts = file ? parseMemoryFile(file.content).facts : [];
      factsByPath.set(path, facts);
    }
    return facts;
  };

  const written = new Set<string>();
  for (const m of matches) {
    const c = m.candidate;
    const text = oneLine(c.text);
    if (m.class === "duplicate") continue;
    if (m.class === "contradiction") {
      needsReview.push(m);
      continue;
    }
    if (written.has(factKey(text))) continue;

    if (m.class === "update") {
      const old = m.memory;
      if (!old) {
        needsReview.push(withReason(m, "The memory line it updates is missing, so nothing is changed."));
        continue;
      }
      const winner = winners.get(`${old.path}#${old.lineId}`);
      if (winner !== m) {
        needsReview.push(
          withReason(m, `Another fact from this note (dated ${winner?.candidate.asOf ?? "later"}) also updates this line; only that one is proposed.`),
        );
        continue;
      }
      // The line as memory_supersede takes it (new_line): from is the note's date, so the old value ends
      // the day the new one was noted; applyEdits adds the key and supersedes link.
      const line = buildLine(text, c, { by: opts.actor, at: today, from: c.asOf, src: c.source });
      if (!line) {
        needsReview.push(withReason(m, UNWRITABLE));
        continue;
      }
      // memory_supersede refuses a new line whose id the file already has (the same text written today).
      const newId = computeLineId(text, today);
      if (factsOf(old.path).some((f) => f.id === newId || f.id.startsWith(`${newId}-`))) {
        needsReview.push(withReason(m, "Memory already has this exact line written today, so nothing is changed."));
        continue;
      }
      edits.push({ kind: "supersede", path: old.path, oldLineId: old.lineId, line, candidate: c });
      written.add(factKey(text));
      continue;
    }

    // new
    const path = m.targetPath;
    if (!path) {
      needsReview.push(withReason(m, "No file was chosen for it."));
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
// Applying edits
// ---------------------------------------------------------------------------

/** Inserts new fact lines at the end of the main content, before a "## History" section if there is one (as memory_append does). */
function insertFacts(body: string, newLines: string[]): string {
  const trimmed = body.replace(/\s+$/, "");
  if (!trimmed.trim()) return `${newLines.join("\n")}\n`;
  const lines = trimmed.split("\n");
  const hist = lines.findIndex((l) => /^\s{0,3}#{1,6}\s+history\s*#*\s*$/i.test(l));
  if (hist === -1) return `${[...lines, ...newLines].join("\n")}\n`;
  const before = lines.slice(0, hist);
  while (before.length > 0 && (before[before.length - 1] ?? "").trim() === "") before.pop();
  return `${[...before, ...newLines, "", ...lines.slice(hist)].join("\n")}\n`;
}

function addSource(fm: Frontmatter, client: string): void {
  if (client && !fm.sources.includes(client)) fm.sources.push(client);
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
  const body = parsed.body.split("\n");
  body.splice(old.line - bodyStartLine(content), 1, closed, replacement);
  return { content: serialiseMemoryFile(parsed.frontmatter, body.join("\n")), by };
}

export interface AppliedFile {
  path: string;
  /** "" when the file is new. */
  before: string;
  after: string;
}

/**
 * The new contents of every file the edits touch, in the order the files first appear. Supersedes
 * close the old line and insert the new one directly after it; appends go at the end of the main
 * content, before a History section. Each file's frontmatter gets updated: today and the writer in
 * sources, as the memory tools do. Every result is re-parsed, validated and checked against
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
      order.push(path);
      current.set(path, original.get(path) ?? "");
    }
    const content = current.get(path) ?? "";
    let by: string;
    if (edit.kind === "supersede") {
      if (content === "") throw new MemoryError("NOT_FOUND", `${path} does not exist, so ${edit.oldLineId} cannot be superseded.`, { details: { path } });
      const done = supersedeIn(path, content, edit, opts.actor ?? "", today);
      current.set(path, done.content);
      by = done.by;
    } else {
      const fact = parseFactLine(edit.line, 1);
      if (!fact?.tag || fact.until || fact.supersededBy || fact.supersedes) throw bug(`${path}: an appended line is not a plain tagged fact.`, { path });
      const parsed = content === "" ? null : parseMemoryFile(content);
      const fm = parsed?.frontmatter ?? { ...emptyFrontmatter(), name: slugOf(path), description: NEW_FILE_DESCRIPTION };
      current.set(path, serialiseMemoryFile(fm, insertFacts(parsed?.body ?? "", [edit.line])));
      by = fact.by ?? opts.actor ?? "";
    }
    const set = writers.get(path) ?? new Set<string>();
    set.add(by);
    writers.set(path, set);
  }

  return order.map((path) => {
    const parsed = parseMemoryFile(current.get(path) ?? "");
    const fm = parsed.frontmatter;
    fm.updated = today;
    if (opts.actor) addSource(fm, opts.actor);
    for (const w of writers.get(path) ?? []) addSource(fm, w);
    const after = serialiseMemoryFile(fm, parsed.body);
    const before = original.get(path) ?? "";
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
 * - lines that are new carry no until or superseded_by (nothing new is born closed).
 * So every line live before is still live, or replaced through a supersede chain.
 */
export function assertEditInvariant(path: string, before: string, after: string): void {
  const old = parseMemoryFile(before);
  const next = parseMemoryFile(after);
  const oldIds = new Set(old.facts.map((f) => f.id));
  const byId = new Map(next.facts.map((f) => [f.id, f]));
  const fail = (message: string, details: Record<string, unknown>): MemoryError => bug(`${path}: ${message}`, { path, ...details });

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
  const kept = new Map<string, number>();
  for (const l of next.body.split("\n")) kept.set(l.trim(), (kept.get(l.trim()) ?? 0) + 1);
  old.body.split("\n").forEach((l, i) => {
    if (l.trim() === "" || factLines.has(start + i)) return;
    const n = kept.get(l.trim()) ?? 0;
    if (n === 0) throw fail(`line ${start + i} would be deleted or changed.`, { line: start + i });
    kept.set(l.trim(), n - 1);
  });
}
