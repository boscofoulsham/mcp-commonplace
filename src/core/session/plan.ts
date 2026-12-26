// Decides what happens to each fact of a session save (docs/session-saving.md has the rules in words).
// Order matters: refuse what must not be stored, skip identical text, follow what the agent said it replaces, follow a
// topic key, and else add. A line is closed only when the caller names it, by id, by its exact text or by key. Identical text is the same
// fact only in one file, under one heading or label; elsewhere the caller has to name the line. Nothing here
// judges what a sentence means: an added fact comes back with the stored lines close to it, and the agent reads them.
import {
  computeLineId,
  droppedCommentWords,
  formatFactLine,
  normaliseKey,
  normaliseNewFactLine,
  othersKept,
  parseFactLine,
  placeText,
  serialiseMemoryFile,
  UNPLAIN_CHAR,
} from "../format.ts";
import { normalisePath, sectionOf, slugOf } from "../paths.ts";
import { scanPrivacy } from "../privacy.ts";
import { byteLength } from "../tool-kit.ts";
import { LIMITS, MemoryError, type FactLine, type PrivacyCategory, type Provenance } from "../types.ts";
import { unreadAt } from "../unread.ts";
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
  stored_line_id?: string | undefined;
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
  /** needs_decision: the facts to choose from for the next call, each ready to send. added: what to send if a similar line is out of date. */
  next?: NextStep[];
}

export interface NextStep {
  when: string;
  send: { text: string; tag: Provenance; key?: string; path?: string; replaces?: string; stored_line_id?: string };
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

export interface PlanOptions {
  client: string;
  view: MemoryView;
  /** Groups of lines (see lineKey) the tidy listed as similar: "none" on one of them settles its whole group. */
  listed?: string[][];
}

/**
 * A bullet with lines below it is quoted whole, with its line breaks. Sent back like that with the line's id, it stands for
 * the sentence the bullet starts with.
 */
function unquote(f: FactInput, view: MemoryView): FactInput {
  if (!/[\r\n]/.test(f.text.trim())) return f;
  const ids = [f.stored_line_id, f.replaces].map((r) => r?.trim().replace(/^.*#/, "").replace(/^id:/, "")).filter(Boolean);
  const same = (l: StoredLine): boolean => [l.whole, lineView(l).text].some((t) => plainText(t) === plainText(f.text));
  const line = ids.flatMap((id) => view.withId(id!)).find(same);
  return line ? { ...f, text: line.sentence } : f;
}

export function planFacts(sent: FactInput[], opts: PlanOptions): SessionPlan {
  const { view } = opts;
  const facts = sent.map((f) => unquote(f, view));
  const meta = { by: opts.client, at: view.today };
  /** The texts of this call, with the files they may be in: any file (undefined) without a path, or next to a line named in replaces. */
  const texts = new Map<string, Set<string | undefined>>();
  for (const f of facts) {
    const c = clean(f, meta);
    if (!("text" in c)) continue;
    const at = texts.get(plainText(c.text)) ?? new Set();
    texts.set(plainText(c.text), at.add(f.replaces?.trim() && !isSeparate(f) ? undefined : f.path?.trim() || undefined));
  }
  // Facts of one call never close each other, also when the call is repeated and the first ones are stored by then.
  for (const l of view.all()) if (l.open && [...texts].some(([t, paths]) => (paths.has(undefined) || paths.has(l.path)) && view.says(l, t))) view.protect(l);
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
      if (r.action === "added") r.next = found.filter((l) => l.fact.tag && !view.says(l, plainText(r.text))).map((l) => adviceFor(r, l, view));
      if (r.next?.length === 0) delete r.next;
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
      // The same text in another file is a fact of its own there, not one this could take the place of.
      ...shown.filter((l) => l.open && l.fact.tag && l !== failed && !(path && l.path !== path && view.says(l, plainText(text)))).map((l) =>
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

  // Whether the fact is in there cannot be told, and writing it would replace the whole file.
  const unread = path === undefined ? undefined : unreadAt(view.unread, path);
  if (unread) return ask(`${unread.path} is in the memory repository but could not be read: ${unread.reason}. Nothing was written for this fact, and the file may hold it already. Try again later; if it stays like this, tell the user that the file has to be repaired. Do not save the fact somewhere else to get around this.`);

  const target = input.replaces?.trim() && !separate ? findTarget(input.replaces.trim(), path, view) : undefined;
  const plain = plainText(text);
  const says = (l: StoredLine): boolean => view.says(l, plain);
  const stored = input.stored_line_id?.trim().replace(/^.*#/, "") || undefined;
  /** What is wrong with stored_line_id for a line that has to be in this file. */
  const misnamed = (l: StoredLine | undefined, file: string): string | undefined => {
    const why = !l ? "is not in that file" : l.closed ? "is not current" : !l.open ? plannedEnd(l) : !says(l) ? "has another text" : undefined;
    return why && `stored_line_id has to name the current line in ${file} with exactly this text, and ${stored} ${why}.`;
  };
  const fact: NewFact = { text, tag, key, client, view };

  // Identical words are the same fact only in one place: in the same file, under the same heading or label. Elsewhere they
  // can be about somebody or something else, so there the caller has to name the line.
  // 1. The caller names a line this fact replaces.
  if (target?.line) {
    const old = target.line;
    if (says(old)) {
      if (path === undefined || path === old.path) return repeat(old, true, fact);
      return ask(`The line named in replaces is in ${old.path} and has this same text. To add it to ${path} as well, call again with replaces "none".`, [old], old);
    }
    if (old.fresh) return ask(SAME_CALL, [old]);
    if (!old.fact.tag) return ask(`The line it would replace ${NO_TAG}. ${addTag(old)}`, [old]);
    const near = view.placeOf(old).id;
    const copies = view.linesIn(old.path).filter((l) => l.open && says(l));
    const named = copies.find((l) => l.fact.id === stored);
    if (stored && !named) return ask(`${misnamed(view.linesIn(old.path).find((l) => l.fact.id === stored), old.path)} Without it, the fact is written in the place of the old line.`, [old]);
    const stays = (l: StoredLine): boolean => view.placeOf(l).id === near || within(l, old);
    // A line that already took the place of another stays there, and this place gets the new value as well.
    const keep = named && (stays(named) || !named.fact.supersedes) ? named : copies.find((l) => view.placeOf(l).id === near);
    const inPlace = keep && stays(keep);
    if (keep) return replaceWithStored(old, keep, fact, inPlace === true);
    if (overreach(tag, old)) return ask(`The line it would replace is [${old.fact.tag}] and this one is only [inferred]. If the user confirmed it, call again with the tag "stated".`, [old]);
    const others = copies.map((l) => `${l.fact.id} ${placeText(view.placeOf(l))}`);
    const done = supersede(old, fact, "you named the line it replaces");
    if (done?.action === "superseded" && others.length > 0) done.reason += ` The same text is also stored in that file as ${others.join(" and ")}, which was left as it is.`;
    return done ?? ask("That line could not be closed safely. Use memory_supersede or memory_str_replace on it.", [old], old);
  }
  // The same call again: this fact took the place of the line named.
  if (target?.now && says(target.now)) return repeat(target.now, false, fact);

  const place = path === undefined ? placeFact(text, view.names) : { path };
  // 2. The same topic key as one current line of the file it goes in. Without a file, that line decides the file.
  const keyed = key && !separate && !target ? view.withKey(key, place.path).filter((l) => place.path === null || !otherProject(place.path, l.path)) : [];
  const holders = keyed.some((l) => l.path === place.path) ? keyed.filter((l) => l.path === place.path) : keyed;
  const holder = holders.length === 1 ? holders[0] : undefined;
  const file = place.path ?? target?.closed?.path ?? holder?.path;

  // The caller meant a line, and no line is the one named. (A line that is closed already is no reason to ask for a stored fact.)
  if (target && !target.closed) return ask(target.problem, target.also);

  // 3. The same text is stored in that file.
  if (file !== undefined && view.has(file)) {
    const here = view.linesIn(file).filter(says);
    if (separate && stored) {
      const named = here.find((l) => l.fact.id === stored);
      return named?.open ? repeat(named, false, fact) : ask(misnamed(view.linesIn(file).find((l) => l.fact.id === stored), file)!);
    }
    const near = (holder?.path === file ? view.placeOf(holder) : view.newPlace(file)).id;
    const at = (l: StoredLine): boolean => l === holder || view.placeOf(l).id === near;
    const same = here.filter((l) => !l.closed && at(l)).sort((x, y) => Number(y === holder) - Number(x === holder) || rank(y.fact.tag) - rank(x.fact.tag))[0];
    if (same && holder?.open && !holder.fresh && same !== holder && same.open && !same.fact.key && !blocked(holder, tag, file)) return replaceWithStored(holder, same, fact, true);
    if (same) return repeat(same, false, fact);
    if (!separate && !target) {
      const planned = here.find((l) => l.starts && at(l));
      if (planned) {
        return { text, action: "already_known", path: file, id: planned.fact.id, existing: lineView(planned), reason: `The memory already has this, and it starts on ${planned.starts}. If it is true now, call again with replaces "none".` };
      }
      const past = here.find((l) => l.closed && !l.starts);
      if (past) {
        // It was true once and has been replaced since: probably an old value.
        const next = successor(past, view);
        return ask(
          `The memory had this${at(past) ? "" : ` ${placeText(view.placeOf(past))}`} and it ended${past.fact.until ? ` on ${past.fact.until}` : ""}${next ? ", replaced by the line shown" : ""}. If it is true again, call again with replaces set to ${next ? next.fact.id : '"none"'}; if you read it in an old source, leave it out.`,
          next ? [next] : [past],
        );
      }
      const other = here.find((l) => !l.closed || l.starts);
      if (other && !holder) {
        const under = placeText(view.placeOf(other));
        return ask(`${file} has this same text ${under}. If that is the fact you mean, it is stored and there is nothing to do. If it is about something else, call again with replaces "none", in words that say what it is about.`, [other], other);
      }
    }
  }
  if (target) return ask(target.problem, target.also);

  if (key && holders.length > 0) {
    if (!holder) return ask(`Several current lines have the key ${key}. ${HOW}`, holders);
    if (holder.open && !holder.fresh && !holder.fact.tag) return ask(`${key} already has a current value, and that line ${NO_TAG}. ${addTag(holder)} Or call again with replaces "none" to keep both.`, [holder]);
    const block = blocked(holder, tag, place.path);
    if (block) return ask(`${key} already has a current value, and ${block}. ${HOW}`, [holder]);
    return supersede(holder, fact, `it has the same key (${key})`) ?? ask(`${key} already has a current value that could not be closed safely. Change it with memory_supersede or memory_str_replace, or call again with replaces "none" to keep both.`, [holder], holder);
  }

  // 4. New.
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

/** For a line that is current today and closes on a later day. */
const plannedEnd = (l: StoredLine): string => `is current until ${l.fact.until}${l.fact.supersededBy ? `, when ${l.fact.supersededBy} takes its place` : ""}`;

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
  /** The line named is closed already, by this same call sent before if the line that is current `now` in its place has the text. */
  closed?: StoredLine;
  now?: StoredLine;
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
  if (closed?.starts) return { closed, problem: `The line named in replaces starts on ${closed.starts}. Change a planned line with memory_str_replace, or call again with replaces "none" to add this as a new fact.`, also: [closed] };
  if (closed && !closed.closed) return { closed, problem: `The line named in replaces ${plannedEnd(closed)}, so it cannot be replaced here. Change the plan with memory_str_replace, or call again with replaces "none" to add this as a new fact.`, also: [closed] };
  if (closed) {
    const next = successor(closed, view);
    return { closed, ...(next ? { now: next } : {}), problem: `The line named in replaces is no longer current${next ? "; the line shown took its place. Call again with its id if this fact replaces that" : '. Call again with replaces "none" to add this as a new fact'}.`, also: next ? [next] : [closed] };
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

/** `inner` is part of the bullet of `outer`. */
const within = (inner: StoredLine, outer: StoredLine): boolean => inner.path === outer.path && inner.fact.line > outer.fact.line && inner.fact.line <= outer.end;

/**
 * The new fact is already stored as `keep`, in the same file, and it replaces another line: close that one, so that the
 * fact is not stored twice. `keep` takes a stronger tag from this call, and the closed line's key, as a new line would.
 * If it stands somewhere else, which only the caller can allow by naming it, it moves to the place of the closed line.
 */
function replaceWithStored(old: StoredLine, keep: StoredLine, f: NewFact, inPlace: boolean): FactResult {
  const { view } = f;
  const before = lineView(old);
  const tag = rank(f.tag) > rank(keep.fact.tag) ? f.tag : keep.fact.tag;
  const problem = (why: string): FactResult => ({
    text: f.text,
    action: "needs_decision",
    path: keep.path,
    id: null,
    reason: `The memory already has this fact, but the line it should replace ${why}`,
    existing: before,
    candidates: [before],
  });
  if (!tag || !old.fact.tag) return problem(`${NO_TAG}. ${addTag(old)}`);
  if (rank(tag) < rank(old.fact.tag)) return problem(`is [${old.fact.tag}] and the stored one only [${tag}]. If the user confirmed it, call again with the tag "stated".`);
  const wanted = keep.fact.key ? undefined : (old.fact.key ?? f.key);
  const key = wanted && view.withKey(wanted, keep.path).every((l) => l.path !== keep.path || l === old || !l.open) ? wanted : undefined;
  const unsafe = "could not be closed safely. Use memory_supersede or memory_str_replace if the old line is wrong.";
  const from = view.placeOf(keep);
  if (inPlace) {
    if (!closeInto(old, keep, view)) return problem(unsafe);
    if (keep.fact.tag && (tag !== keep.fact.tag || key)) {
      const d = view.draft(keep.path);
      const undo = d.checkpoint();
      const raw = rewriteFact(keep.fact, { tag, ...(key ? { key } : {}) });
      d.replace(keep.fact.line, raw);
      const after = d.facts().find((x) => x.line === keep.fact.line);
      if (after?.id !== keep.fact.id || after.text !== keep.fact.text || raw.length > LIMITS.maxLineChars) undo();
    }
  } else {
    const why = moveInto(old, keep, { tag, ...(key ? { key } : {}) }, view);
    if (why) return problem(why === "unsafe" ? unsafe : `cannot take its place: ${why} Move it by hand with memory_str_replace, or call again without stored_line_id to write the fact there as well.`);
  }
  view.draft(old.path).stamp(view.today, null);
  view.reload(old.path);
  const now = view.linesIn(keep.path).find((l) => l.fact.id === keep.fact.id);
  if (now) view.protect(now);
  return { text: f.text, action: "superseded", path: keep.path, id: keep.fact.id, reason: `Already stored${inPlace ? "" : ` ${placeText(from)}, and moved from there to the place of the line it replaces`}; that line is now closed on ${view.today}.`, existing: before };
}

/** Closes `old`, and puts the stored bullet `keep` behind it as its successor. Says why it cannot, or null. */
function moveInto(old: StoredLine, keep: StoredLine, change: { tag: Provenance; key?: string }, view: MemoryView): string | null {
  if (within(old, keep)) return "the line to close is part of the stored one.";
  if (keep.below) return "the stored line has text without an indent right below it, which may belong to it.";
  const d = view.draft(old.path);
  const rows = d.content.replace(/\r\n/g, "\n").split("\n");
  const block = rows.slice(keep.fact.line - 1, keep.end);
  const indent = (raw: string): string => /^\s*/.exec(raw)![0];
  if (block.length > 1 && indent(old.fact.raw) !== indent(keep.fact.raw)) return "the stored line has lines below it and another indent.";
  const closed = closedLine(old.fact, view.today, keep.fact.id, change.key);
  const first = droppedCommentWords(keep.fact.raw) ? "" : indent(old.fact.raw) + rewriteFact(keep.fact, { ...change, from: keep.fact.from ?? view.today, supersedes: old.fact.id }).trimStart();
  if (!closed || !first || Math.max(closed.length, first.length) > LIMITS.maxLineChars) return "unsafe";
  const undo = d.checkpoint();
  const before = d.facts();
  d.replace(old.fact.line, closed);
  d.move(keep.fact.line, block.length, old.end, [first, ...block.slice(1)]);
  const after = d.facts();
  const [was, now] = [old, keep].map((l) => after.find((x) => x.id === l.fact.id));
  if (was?.supersededBy !== keep.fact.id || was.text !== old.fact.text || now?.supersedes !== old.fact.id || now.text !== keep.fact.text || !othersKept(before, after, [old.fact.id, keep.fact.id])) {
    undo();
    return "unsafe";
  }
  return null;
}

/** What to send if a line shown as similar to a fact just added is out of date. */
function adviceFor(r: FactResult, l: StoredLine, view: MemoryView): NextStep {
  const now = view.linesIn(r.path!).find((x) => x.fact.id === r.id)!.fact;
  const here = l.path === r.path;
  const confirm = overreach(now.tag!, l);
  return {
    when: `${confirm ? "the user confirmed that " : ""}the fact changed and ${l.fact.id} is out of date${here ? "" : `; it is then written in ${l.path} too`}`,
    send: {
      text: r.text,
      tag: confirm ? "stated" : now.tag!,
      path: l.path,
      replaces: view.withId(l.fact.id).length > 1 ? `${l.path}#${l.fact.id}` : l.fact.id,
      ...(here ? { stored_line_id: r.id! } : {}),
    },
  };
}

/** Closes `old` as replaced by a line stored in the same file. Its text stays there as history. */
export function closeInto(old: StoredLine, keep: StoredLine, view: MemoryView): boolean {
  const raw = closedLine(old.fact, view.today, keep.fact.id);
  if (!raw || raw.length > LIMITS.maxLineChars) return false;
  const d = view.draft(old.path);
  const undo = d.checkpoint();
  d.replace(old.fact.line, raw);
  d.relyOn(keep.fact.line);
  const after = d.facts();
  const closed = after.find((x) => x.line === old.fact.line);
  const kept = after.find((x) => x.line === keep.fact.line);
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
  const known = d.facts();
  d.replace(old.fact.line, closed);
  // After everything that belongs to the old bullet, or the new line would take its wrapped lines and sub-items over.
  d.insertAfter(old.end, line);
  d.stamp(view.today, f.client);
  const facts = d.facts();
  const was = facts.find((x) => x.id === old.fact.id);
  const now = facts.find((x) => x.id === id);
  if (!othersKept(known, facts, [old.fact.id]) || was?.supersededBy !== id || was.text !== old.fact.text || now?.supersedes !== old.fact.id || now.text !== f.text || byteLength(d.content) > LIMITS.maxFileBytes) {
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
