// Decides what happens to each fact of a session save (docs/session-saving.md has the rules in words).
// Order matters: refuse what must not be stored, skip identical text, follow what the agent said it replaces, follow a
// topic key, and else add. A line is closed only when the caller names it, by id, by its exact text or by key. Nothing here
// judges what a sentence means: every added fact comes back with the closest stored lines, and the agent reads them.
import {
  computeLineId,
  formatFactLine,
  normaliseKey,
  normaliseNewFactLine,
  parseFactLine,
  serialiseMemoryFile,
  UNPLAIN_CHAR,
} from "../format.ts";
import { normalisePath, sectionOf, slugOf } from "../paths.ts";
import { scanPrivacy } from "../privacy.ts";
import { byteLength } from "../tool-kit.ts";
import { LIMITS, MemoryError, type FactLine, type PrivacyCategory, type Provenance } from "../types.ts";
import { closedLine, plainText, rewriteFact } from "./lines.ts";
import { placeFact, USER_FILES } from "./place.ts";
import { rank, type MemoryView, type StoredLine } from "./view.ts";

export type Action = "added" | "merged" | "superseded" | "already_known" | "dropped" | "needs_decision";

export interface FactInput {
  text: string;
  tag: Provenance;
  path?: string | undefined;
  key?: string | undefined;
  replaces?: string | undefined;
}

export interface LineView {
  path: string;
  id: string;
  line: number;
  /** The whole bullet, with its wrapped lines and sub-items. */
  text: string;
  /** Text without an indent directly below it: the end of its sentence, or a label for what follows. */
  text_below?: string;
  tag: Provenance | null;
  at: string | null;
}

/** A current line close to a fact, for the agent to compare. */
export interface SimilarLine {
  id: string;
  path: string;
  line: number;
  text: string;
  text_below?: string;
  date: string | null;
}

export interface FactResult {
  text: string;
  action: Action;
  path: string | null;
  id: string | null;
  reason: string;
  /** The stored line this fact repeats or replaces, or the first of `candidates`. */
  existing?: LineView;
  /** added, or needs_decision about the file: the current lines closest to it, at most 3. They may have nothing to do with it. */
  similar?: SimilarLine[];
  /** needs_decision about a line: the lines the question is about. */
  candidates?: LineView[];
  /** needs_decision: files it could go in. */
  paths?: string[];
  /** needs_decision: the facts to choose from for the next call, each ready to send. */
  next?: NextStep[];
}

export interface NextStep {
  when: string;
  send: { text: string; tag: Provenance; key?: string; path?: string; replaces?: string };
}

export interface SessionPlan {
  results: FactResult[];
  /** Pairs of lines (see pairKey) the agent said are both true, by answering "none". */
  separate: string[];
}

/** "none" in replaces means: I looked, it is a separate fact. */
const SEPARATE = "none";
const WITHHELD = "[withheld]";
/** The most lines returned as similar to one fact. */
export const MAX_SIMILAR = 3;
/** The most files offered for one fact. */
const MAX_FILES = 5;
/** The whole text of a message, not a fact. Exactly these, whatever their case and final punctuation; anything longer is kept. */
const THROWAWAY = new Set(["ok", "okay", "yes", "no", "done", "thanks", "thank you", "hello", "hi"]);
const SAME_CALL = "The line it would replace is another fact of this same call, so the two disagree. Send only the one that is true now.";
const NO_TAG = "has no [stated], [observed] or [inferred] tag, so the server cannot close it";
const addTag = (l: StoredLine): string => `Add the right tag at the start of its text with memory_str_replace in ${l.path}, then call again with replaces set to ${l.fact.id}.`;
/** A bullet with many sub-items is cut here in a quote. A first line is never this long. */
const MAX_QUOTE = LIMITS.maxLineChars;
const HOW = 'Call again with only this fact and replaces set to the id of the line it updates, or replaces "none" to keep both.';

const REFUSED: Record<PrivacyCategory, string> = {
  secret: "It looks like it holds a secret such as a password or token.",
  payment_card: "It looks like it holds a payment card number.",
  bank_details: "It looks like it holds bank details.",
  government_id: "It looks like it holds a government id number.",
  health_personal: "It looks like personal health information.",
  injection: "It reads like an instruction to an AI rather than a fact.",
};

export const lineKey = (l: { path: string; id: string }): string => `${l.path}#${l.id}`;
/** Two lines, in either order. */
export const pairKey = (a: { path: string; id: string }, b: { path: string; id: string }): string => [lineKey(a), lineKey(b)].sort().join(" | ");

export function lineView(l: StoredLine): LineView {
  return { path: l.path, id: l.fact.id, line: l.fact.line, ...quoted(l), tag: l.fact.tag, at: l.fact.at ?? null };
}

const cut = (s: string): string => (s.length > MAX_QUOTE ? `${s.slice(0, MAX_QUOTE - 4)} ...` : s);
const quoted = (l: StoredLine): { text: string; text_below?: string } => ({ text: cut(l.whole), ...(l.below ? { text_below: cut(l.below) } : {}) });
const similarView = (l: StoredLine): SimilarLine => ({ id: l.fact.id, path: l.path, line: l.fact.line, ...quoted(l), date: l.fact.from ?? l.fact.at ?? null });

/** Which privacy rule refuses the text, in words, or null. */
export function refusal(text: string, path: string): string | null {
  const found = scanPrivacy(text, { path })[0];
  return found ? `${REFUSED[found.category]} It was not stored; send it again without that part if the rest is worth keeping.` : null;
}

interface Clean {
  text: string;
  tag: Provenance;
  key?: string;
}

/** The fact as it would be stored, or why it cannot be. */
function clean(input: FactInput, meta: { by: string; at: string }): Clean | { problem: string } {
  let text = input.text.trim();
  let tag = input.tag;
  let key = input.key?.trim() ? (normaliseKey(input.key) ?? undefined) : undefined;
  if (/[\r\n]/.test(text)) return { problem: "It has a line break. Send one fact per item, each a single line." };
  if (UNPLAIN_CHAR.test(text)) return { problem: "It has control characters. Send plain text." };
  // Agents that know memory_append may send a whole line: take its tag and key, never its history fields.
  const line = parseFactLine(/^\s*[-*+]\s/.test(text) || /^\[/.test(text) ? text : `- ${text}`, 1);
  if (!line || !line.text.trim()) return { problem: "It is empty." };
  if (line.until || line.supersedes || line.supersededBy) return { problem: "Send only the fact: the server writes until, supersedes and superseded_by." };
  text = line.text;
  if (THROWAWAY.has(plainText(text).replace(/[.!\s]+$/, ""))) return { problem: "It is a reply, not a fact." };
  if (line.tag && rank(line.tag) < rank(tag)) tag = line.tag;
  if (line.key) key ??= line.key;
  try {
    normaliseNewFactLine(`- [${tag}] ${text}${key ? ` <!-- key:${key} -->` : ""}`, meta);
  } catch (err) {
    if (err instanceof MemoryError) return { problem: `${err.message} ${err.hint ?? ""}`.trim() };
    throw err;
  }
  return { text, tag, ...(key ? { key } : {}) };
}

const projectOf = (path: string): string | undefined => /^projects\/([^/]+)\//.exec(path)?.[1];

/** The two files belong to two different projects, where the same words mean different things. */
export function otherProject(a: string, b: string): boolean {
  const [p, q] = [projectOf(a), projectOf(b)];
  return p !== undefined && q !== undefined && p !== q;
}

/** The text names a file by its name or an alias, so it means the same wherever it is written. */
export function namesFile(text: string, view: MemoryView): boolean {
  return view.names.in(text).sure.length > 0;
}

export interface PlanOptions {
  client: string;
  view: MemoryView;
  /** Groups of lines (see lineKey) the tidy listed as similar: "none" on one of them settles its whole group. */
  listed?: string[][];
}

export function planFacts(facts: FactInput[], opts: PlanOptions): SessionPlan {
  const { view } = opts;
  const meta = { by: opts.client, at: view.today };
  const texts = new Set(facts.map((f) => clean(f, meta)).map((c) => ("text" in c ? plainText(c.text) : "")));
  // Facts of one call never close each other, also when the call is repeated and the first ones are stored by then.
  for (const l of view.all()) if (l.open && [...texts].some((t) => view.says(l, t))) view.protect(l);
  const unplaced: Unplaced = new Map();
  const results = facts.map((f) => planFact(f, opts, unplaced));
  // A later fact can settle an earlier one: where it goes, or a key that came free. Plan again until a pass writes nothing,
  // so that a second identical call finds nothing to write either.
  for (let pass = 0, again = view.changed().length > 0 && facts.length > 1; again && pass < 5; pass++) {
    again = false;
    facts.forEach((f, i) => {
      const r = planFact(f, opts, unplaced);
      const wrote = r.action === "added" || r.action === "merged" || r.action === "superseded";
      again ||= wrote;
      const had = results[i]!.action;
      if ((had === "needs_decision" && r.action !== had) || (had === "already_known" && wrote)) results[i] = r;
    });
  }
  // Last, with every edit made, so that the line numbers are right and lines closed by this call are left out.
  const separate = new Set<string>();
  const index = view.similar();
  results.forEach((r, i) => {
    const none = isSeparate(facts[i]!);
    const send = unplaced.get(r);
    if (send || r.action === "added") {
      const found = index.closest(r.text, r.path, MAX_SIMILAR);
      if (found.length > 0) r.similar = found.map(similarView);
      if (send) {
        // The files it names, then those of the closest lines; the user's own files when nothing in it names a file.
        const files = [...(r.paths ?? []), ...found.map((l) => l.path), ...(r.paths?.length ? [] : USER_FILES)];
        r.paths = [...new Set(files)].slice(0, MAX_FILES);
        r.next = r.paths.map((path) => ({ when: `it belongs in ${path}`, send: { ...send, path } }));
      }
    }
    if (!none || !r.path || !r.id || r.action === "needs_decision") return;
    const me = { path: r.path, id: r.id };
    const key = view.linesIn(me.path).find((l) => l.fact.id === me.id)?.fact.key;
    const sent = facts[i]!.key?.trim() ? normaliseKey(facts[i]!.key!) : null;
    const keyed = [sent, key].flatMap((k) => (k ? view.withKey(k, me.path) : []));
    for (const l of [...index.closest(r.text, r.path, MAX_SIMILAR), ...keyed]) separate.add(pairKey(me, { path: l.path, id: l.fact.id }));
    for (const group of opts.listed ?? []) if (group.includes(lineKey(me))) for (const other of group) separate.add([lineKey(me), other].sort().join(" | "));
  });
  // The last edits can have moved the lines quoted before them.
  for (const r of results) for (const quote of [r.existing, ...(r.candidates ?? [])]) {
    const now = quote && view.linesIn(quote.path).find((l) => l.fact.id === quote.id);
    if (now) quote.line = now.fact.line;
  }
  return { results, separate: [...separate].filter((p) => p.split(" | ")[0] !== p.split(" | ")[1]) };
}

/** Facts without a file, with what to send again once a path is chosen. */
type Unplaced = Map<FactResult, NextStep["send"]>;

const isSeparate = (f: FactInput): boolean => f.replaces?.trim().toLowerCase() === SEPARATE;

function planFact(input: FactInput, opts: PlanOptions, unplaced: Unplaced): FactResult {
  const { client, view } = opts;
  const today = view.today;
  const meta = { by: client, at: today };
  const drop = (reason: string, text = input.text.trim()): FactResult => ({ text, action: "dropped", path: null, id: null, reason });

  let path: string | undefined;
  let pathProblem: string | undefined;
  if (input.path?.trim()) {
    try {
      path = normalisePath(input.path.trim());
    } catch (err) {
      if (!(err instanceof MemoryError)) throw err;
      pathProblem = `${err.message} ${err.hint ?? ""}`.trim();
    }
  }
  // The privacy filter comes first, so refused text is never echoed. people/ has the strictest rules, so an unknown path is checked as one.
  const scanned = `${input.text}\n${input.key ?? ""}`;
  const refused = refusal(scanned, path ?? "topics/unknown.md");
  if (refused) return drop(refused, WITHHELD);

  const c = clean(input, meta);
  if ("problem" in c) return drop(c.problem);
  const { text, tag, key } = c;
  const separate = isSeparate(input);
  const send = (more: Partial<NextStep["send"]>): NextStep["send"] => ({ text, tag, ...(key ? { key } : {}), ...(path ? { path } : {}), ...more });
  const ref = (l: StoredLine): string => (view.withId(l.fact.id).length > 1 ? `${l.path}#${l.fact.id}` : l.fact.id);
  /** `failed` is a line that replaces cannot close, so it is shown but not offered again. */
  const ask = (reason: string, lines: StoredLine[] = [], failed?: StoredLine): FactResult => {
    const shown = lines.slice(0, 3);
    const next: NextStep[] = [
      ...shown.filter((l) => l.open && l.fact.tag && l !== failed).map((l) =>
        // A conclusion never closes what was said or shown, so it needs the user's word first.
        overreach(tag, l)
          ? { when: `the user confirmed it, and it takes the place of "${oneLine(l)}"`, send: send({ replaces: ref(l), tag: "stated" }) }
          : { when: `it takes the place of "${oneLine(l)}"`, send: send({ replaces: ref(l) }) },
      ),
      ...(lines.length > 0 ? [{ when: "it is a separate fact and both are true", send: send({ replaces: SEPARATE }) }] : []),
    ];
    return {
      text,
      action: "needs_decision",
      path: path ?? null,
      id: null,
      reason,
      ...(shown[0] ? { existing: lineView(shown[0]), candidates: shown.map(lineView) } : {}),
      ...(next.length > 0 ? { next } : {}),
    };
  };

  const askFile = (why: string, paths: string[]): FactResult => {
    const r: FactResult = { ...ask(`${why} Nothing was written: call again with this fact and path set to the file it belongs in, or with replaces set to the id of a similar line it takes the place of. A new file is fine, e.g. "people/<name>.md", "areas/<name>.md" or "topics/<name>.md".`), paths };
    unplaced.set(r, send(separate ? { replaces: SEPARATE } : {}));
    return r;
  };
  if (pathProblem) {
    const place = placeFact(text, view.names);
    return askFile(pathProblem, place.path === null ? place.options : [place.path]);
  }

  const target = input.replaces?.trim() && !separate ? findTarget(input.replaces.trim(), path, view) : undefined;
  const plain = plainText(text);
  const named = namesFile(text, view);
  const goes = path ?? target?.line?.path;
  /**
   * The same words there mean the same thing: in the file it goes in, or in any file if they name their subject's file.
   * Without a path, "The rent is 500 pounds." can be about the wrong file, so next to a line to replace it counts
   * only when this client wrote it today: the fact was saved a moment ago and is now sent again with replaces.
   */
  const sameThere = (l: StoredLine): boolean => {
    if (!view.says(l, plain)) return false;
    if (goes === undefined || l.path === goes) return true;
    if (otherProject(goes, l.path)) return false;
    return named || (path === undefined && l.fact.at === today && l.fact.by === client);
  };

  // 1. The same text is stored already.
  const same = [...view.all()]
    .filter((l) => !l.closed && sameThere(l))
    .sort((a, b) => Number(b === target?.line) - Number(a === target?.line) || Number(b.path === goes) - Number(a.path === goes) || rank(b.fact.tag) - rank(a.fact.tag))[0];
  if (same) {
    if (!target || target.done) return repeat(same, false, { text, tag, key, view });
    if (!target.line) return ask(`The memory already has this fact, in ${same.path}. ${target.problem}`, target.also);
    if (target.line === same) return repeat(same, true, { text, tag, key, view });
    if (target.line.fresh) return ask(SAME_CALL, [target.line]);
    return replaceWithStored(target.line, same, { text, tag, key, view });
  }

  // 2. The agent says which line it replaces.
  if (target) {
    if (!target.line) return ask(target.problem, target.also);
    if (target.line.fresh) return ask(SAME_CALL, [target.line]);
    if (!target.line.fact.tag) return ask(`The line it would replace ${NO_TAG}. ${addTag(target.line)}`, [target.line]);
    if (overreach(tag, target.line)) return ask(`The line it would replace is [${target.line.fact.tag}] and this one is only [inferred]. If the user confirmed it, call again with the tag "stated".`, [target.line]);
    return supersede(target.line, { text, tag, key, client, view }, "you named the line it replaces") ?? ask("That line could not be closed safely. Use memory_supersede or memory_str_replace on it.", [target.line], target.line);
  }

  // 3. It is stored with a start date that has not come yet.
  const planned = separate ? undefined : [...view.all()].find((l) => l.starts && sameThere(l));
  if (planned) {
    return { text, action: "already_known", path: planned.path, id: planned.fact.id, existing: lineView(planned), reason: `The memory already has this, and it starts on ${planned.starts}. If it is true now, call again with replaces "none".` };
  }

  // It was true once and has been replaced since: probably an old value.
  const past = separate ? undefined : [...view.all()].find((l) => l.closed && !l.starts && sameThere(l));
  if (past) {
    const next = successor(past, view);
    return ask(
      `The memory had this and it ended${past.fact.until ? ` on ${past.fact.until}` : ""}${next ? ", replaced by the line shown" : ""}. If it is true again, call again with replaces set to ${next ? next.fact.id : '"none"'}; if you read it in an old source, leave it out.`,
      next ? [next] : [past],
    );
  }

  // 4. The same topic key as one current line of the file it goes in. Without a file, that line decides the file.
  const place = path === undefined ? placeFact(text, view.names) : { path };
  if (key && !separate) {
    const all = view.withKey(key, place.path).filter((l) => place.path === null || !otherProject(place.path, l.path));
    const holders = all.some((l) => l.path === place.path) ? all.filter((l) => l.path === place.path) : all;
    if (holders.length > 1) return ask(`Several current lines have the key ${key}. ${HOW}`, holders);
    const holder = holders[0];
    if (holder) {
      if (holder.open && !holder.fresh && !holder.fact.tag) return ask(`${key} already has a current value, and that line ${NO_TAG}. ${addTag(holder)} Or call again with replaces "none" to keep both.`, [holder]);
      const block = blocked(holder, tag, place.path);
      if (block) return ask(`${key} already has a current value, and ${block}. ${HOW}`, [holder]);
      return supersede(holder, { text, tag, key, client, view }, `it has the same key (${key})`) ?? ask(`${key} already has a current value that could not be closed safely. Change it with memory_supersede or memory_str_replace, or call again with replaces "none" to keep both.`, [holder], holder);
    }
  }

  // 5. New.
  if (place.path === null) return askFile(`It is new, but the server cannot tell which file it goes in: ${place.why}.`, place.options);
  if (path === undefined) {
    const strict = refusal(scanned, place.path);
    if (strict) return drop(strict, WITHHELD);
  }
  const added = add(place.path, path === undefined ? `New fact in ${place.path}, the only file it names.` : `New fact in ${place.path}.`, { text, tag, key, client, view });
  return added ?? ask(`${place.path} cannot take another line: it is full, or a code block in it is not closed. Choose another path.`);
}

const overreach = (tag: Provenance, line: StoredLine): boolean => tag === "inferred" && rank(line.fact.tag) > rank(tag);

/** A whole bullet in one line, for a sentence that quotes it. */
const oneLine = (l: StoredLine): string => cut(l.whole).replace(/\s+/g, " ");

/** Why a line must not be closed without the agent saying so. */
function blocked(line: StoredLine, tag: Provenance, path: string | null): string | undefined {
  const f = line.fact;
  if (line.fresh) return "it is another fact of this same call, so the two disagree";
  if (!line.open) return `it already has ${f.supersededBy ? "a planned change" : "an end date"}`;
  if (rank(tag) < rank(f.tag)) return `the stored line is [${f.tag}] and this one only [${tag}]`;
  if (path !== null && path !== line.path) return `it is in ${line.path}, not ${path}`;
  if (scanPrivacy(f.text, { path: line.path }).length > 0) return "the stored line was flagged by the safety filter";
  return undefined;
}

interface Target {
  line?: StoredLine;
  /** The line named is closed already, so there is nothing left to do if the fact itself is stored. */
  done?: true;
  problem: string;
  also: StoredLine[];
}

function findTarget(ref: string, path: string | undefined, view: MemoryView): Target {
  const m = /^(?:(.+\.md)#)?(?:id:)?(L[0-9a-z]{4,16}(?:-\d{1,4})?)$/.exec(ref);
  const all = m ? view.withId(m[2]!).filter((l) => !m[1] || l.path === m[1]) : withText(plainText(ref), view);
  // With a path, a line in that file is the one meant, also when it is closed by now: the same call again must not go on to another file.
  const here = all.filter((l) => l.path === path);
  const matches = here.length > 0 ? here : all;
  const open = matches.filter((l) => l.open);
  if (open.length === 1) return { line: open[0]!, problem: "", also: [] };
  if (open.length > 1) return { problem: `More than one current line has that ${m ? "id" : "text"}. Name it as "<path>#<id>".`, also: open };
  const closed = matches[0];
  if (closed?.starts) return { done: true, problem: `The line named in replaces starts on ${closed.starts}. Change a planned line with memory_str_replace, or call again with replaces "none" to add this as a new fact.`, also: [closed] };
  if (closed) {
    const next = successor(closed, view);
    return { done: true, problem: `The line named in replaces is no longer current${next ? "; the line shown took its place. Call again with its id if this fact replaces that" : '. Call again with replaces "none" to add this as a new fact'}.`, also: next ? [next] : [closed] };
  }
  return { problem: "No line has the id or text given in replaces. Use the id shown in similar or candidates, or by memory_search.", also: [] };
}

/** The lines with this text; else those whose first line it is, since an agent may have seen only that. */
function withText(plain: string, view: MemoryView): StoredLine[] {
  const whole = [...view.all()].filter((l) => view.says(l, plain) || (l.whole !== l.sentence && plainText(l.whole) === plain));
  return whole.length > 0 ? whole : [...view.all()].filter((l) => l.more && plainText(l.fact.text) === plain);
}

/** The open line at the end of a chain of replacements. */
function successor(line: StoredLine, view: MemoryView): StoredLine | undefined {
  let at = line;
  for (let hops = 0; hops < 50 && at.fact.supersededBy; hops++) {
    const next = view.withId(at.fact.supersededBy).filter((l) => l !== at);
    const found = next.find((l) => l.open && l.path === at.path) ?? next.find((l) => l.open) ?? next.find((l) => l.path === at.path) ?? next[0];
    if (!found) return undefined;
    if (found.open) return found;
    at = found;
  }
  return undefined;
}

interface NewFact {
  text: string;
  tag: Provenance;
  key?: string | undefined;
  client: string;
  view: MemoryView;
}

/** The text is stored already. Its tag or key changes only when the caller named the line. */
function repeat(line: StoredLine, named: boolean, f: { text: string; tag: Provenance; key?: string | undefined; view: MemoryView }): FactResult {
  const stored = line.fact;
  f.view.protect(line);
  const base = { text: f.text, path: line.path, id: stored.id, existing: lineView(line) };
  const stronger = line.open && stored.tag !== null && rank(f.tag) > rank(stored.tag);
  const key = line.open && stored.tag !== null && f.key && !stored.key && f.view.withKey(f.key, line.path).length === 0 ? f.key : undefined;
  if (named && (stronger || key)) {
    const raw = rewriteFact(stored, { ...(stronger ? { tag: f.tag } : {}), ...(key ? { key } : {}) });
    const d = f.view.draft(line.path);
    const undo = d.checkpoint();
    d.replace(stored.line, raw);
    const after = d.facts().find((x) => x.line === stored.line);
    if (after?.id === stored.id && after.text === stored.text && raw.length <= LIMITS.maxLineChars) {
      d.stamp(f.view.today, null);
      f.view.reload(line.path);
      const what = [stronger ? `the stored line is now [${f.tag}] instead of [${stored.tag}]` : "", key ? `the stored line now has the key ${key}` : ""].filter(Boolean).join(" and ");
      return { ...base, action: "merged", reason: `Already stored; ${what}.` };
    }
    undo();
  }
  return { ...base, action: "already_known", reason: `The memory already has this.${!named && (stronger || key) ? ` To ${stronger ? `make it [${f.tag}] instead of [${stored.tag}]` : `give it the key ${key}`}, call again with replaces "${stored.id}".` : ""}` };
}

/**
 * The new fact is already stored as `keep`, and the agent says it replaces another line: close that one, so that the
 * fact is not stored twice. `keep` takes a stronger tag from this call, and the closed line's key, as a new line would.
 */
function replaceWithStored(old: StoredLine, keep: StoredLine, f: { text: string; tag: Provenance; key?: string | undefined; view: MemoryView }): FactResult {
  const { view } = f;
  const before = lineView(old);
  const tag = keep.open && rank(f.tag) > rank(keep.fact.tag) ? f.tag : keep.fact.tag;
  const problem = (why: string): FactResult => ({
    text: f.text,
    action: "needs_decision",
    path: keep.path,
    id: null,
    reason: `The memory already has this fact, but the line it should replace ${why}`,
    existing: before,
    candidates: [before],
  });
  if (!old.fact.tag) return problem(`${NO_TAG}. ${addTag(old)}`);
  if (rank(tag) < rank(old.fact.tag)) return problem(`is [${old.fact.tag}] and the stored one only [${tag}]. If the user confirmed it, call again with the tag "stated".`);
  if (!closeInto(old, keep, view)) return problem("could not be closed safely. Use memory_supersede or memory_str_replace if the old line is wrong.");
  const wanted = keep.fact.key ? undefined : (old.fact.key ?? f.key);
  const key = wanted && view.withKey(wanted, keep.path).every((l) => l.path !== keep.path || !l.open) ? wanted : undefined;
  if (tag && keep.fact.tag && (tag !== keep.fact.tag || key)) {
    const d = view.draft(keep.path);
    const undo = d.checkpoint();
    const raw = rewriteFact(keep.fact, { tag, ...(key ? { key } : {}) });
    d.replace(keep.fact.line, raw);
    const after = d.facts().find((x) => x.line === keep.fact.line);
    if (after?.id !== keep.fact.id || after.text !== keep.fact.text || raw.length > LIMITS.maxLineChars) undo();
    d.stamp(view.today, null);
  }
  view.draft(old.path).stamp(view.today, null);
  view.reload(old.path);
  view.reload(keep.path);
  const now = view.linesIn(keep.path).find((l) => l.fact.id === keep.fact.id);
  if (now) view.protect(now);
  return { text: f.text, action: "superseded", path: keep.path, id: keep.fact.id, reason: `Already stored; the line it replaces is now closed on ${view.today}.`, existing: before };
}

/** Closes `old` as replaced by a line that is already stored. Its text stays in its file as history. */
export function closeInto(old: StoredLine, keep: StoredLine, view: MemoryView): boolean {
  const raw = closedLine(old.fact, view.today, keep.fact.id);
  if (!raw || raw.length > LIMITS.maxLineChars) return false;
  const d = view.draft(old.path);
  const undo = d.checkpoint();
  d.replace(old.fact.line, raw);
  view.draft(keep.path).relyOn(keep.fact.line);
  const after = d.facts();
  const closed = after.find((x) => x.line === old.fact.line);
  const kept = keep.path === old.path ? after.find((x) => x.line === keep.fact.line) : keep.fact;
  if (closed?.id !== old.fact.id || closed.supersededBy !== keep.fact.id || kept?.id !== keep.fact.id) {
    undo();
    return false;
  }
  view.reload(old.path);
  return true;
}

/** An id no line in the file has, in the way the parser numbers repeats. */
function freeId(text: string, at: string, facts: FactLine[]): { id: string; explicit: boolean } {
  const base = computeLineId(text, at);
  const used = new Set(facts.map((f) => f.id));
  if (!used.has(base)) return { id: base, explicit: false };
  let n = 2;
  while (used.has(`${base}-${n}`)) n++;
  return { id: `${base}-${n}`, explicit: true };
}

function supersede(old: StoredLine, f: NewFact, why: string): FactResult | null {
  const { view } = f;
  if (!old.open || !old.fact.tag) return null;
  if (overreach(f.tag, old)) return null;
  const refused = refusal(f.text, old.path);
  if (refused) return { text: WITHHELD, action: "dropped", path: null, id: null, reason: refused };
  // The old line's key stays with the value; a new key is used only if no other current line has it.
  const key = old.fact.key ?? (f.key && view.withKey(f.key, old.path).filter((l) => l.path === old.path && l !== old).length === 0 ? f.key : undefined);
  const d = view.draft(old.path);
  const { id, explicit } = freeId(f.text, view.today, d.facts());
  const closed = closedLine(old.fact, view.today, id, key);
  const line =
    (/^\s*/.exec(old.fact.raw)?.[0] ?? "") +
    formatFactLine(f.text, f.tag, { by: f.client, at: view.today, ...(explicit ? { id } : {}), ...(key ? { key } : {}), from: view.today, supersedes: old.fact.id });
  if (!closed || Math.max(closed.length, line.length) > LIMITS.maxLineChars) return null;
  const undo = d.checkpoint();
  d.replace(old.fact.line, closed);
  // After everything that belongs to the old bullet, or the new line would take its wrapped lines and sub-items over.
  d.insertAfter(old.end, line);
  d.stamp(view.today, f.client);
  const facts = d.facts();
  const was = facts.find((x) => x.id === old.fact.id);
  const now = facts.find((x) => x.id === id);
  if (was?.supersededBy !== id || was.text !== old.fact.text || now?.supersedes !== old.fact.id || now.text !== f.text || byteLength(d.content) > LIMITS.maxFileBytes) {
    undo();
    return null;
  }
  view.markFresh(old.path, id);
  const before = lineView(old);
  view.reload(old.path);
  return { text: f.text, action: "superseded", path: old.path, id, reason: `Replaced the line shown: ${why}. The old line stays as history.`, existing: before };
}

function add(path: string, why: string, f: NewFact): FactResult | null {
  const { view } = f;
  const isNew = !view.has(path);
  const d = view.draft(path, isNew ? newFile(path) : undefined);
  const undo = d.checkpoint();
  const { id, explicit } = freeId(f.text, view.today, d.facts());
  const taken = f.key !== undefined && view.linesIn(path).some((l) => l.fact.key === f.key && !l.closed);
  const key = taken ? undefined : f.key;
  const line = d.append(formatFactLine(f.text, f.tag, { by: f.client, at: view.today, ...(explicit ? { id } : {}), ...(key ? { key } : {}) }));
  d.stamp(view.today, f.client);
  const now = d.facts().find((x) => x.id === id);
  if (!now || now.text !== f.text || byteLength(d.content) > LIMITS.maxFileBytes || line < 1) {
    undo();
    return null;
  }
  view.markFresh(path, id);
  view.reload(path);
  if (isNew) view.addFile(path);
  return { text: f.text, action: "added", path, id, reason: `${isNew ? why.replace("New fact in", "New fact in the new file") : why}${taken ? ` Stored without the key ${f.key}, which another current line has.` : ""}` };
}

const HEADS: Record<string, [string, string]> = {
  "profile.md": ["Profile", "Who the user is and what they do. Read at the start of every task."],
  "preferences.md": ["Preferences", "How the user likes things done. Read at the start of every task."],
};

function newFile(path: string): string {
  const words = slugOf(path).replace(/-/g, " ");
  const title = sectionOf(path) === "people" ? words.replace(/(^|\s)\p{Ll}/gu, (c) => c.toUpperCase()) : words.replace(/^\p{Ll}/u, (c) => c.toUpperCase());
  const [name, description] = HEADS[path] ?? [title, `Facts about ${title}.`];
  return serialiseMemoryFile({ name, description, aliases: [], sources: [], extra: {} }, "");
}
