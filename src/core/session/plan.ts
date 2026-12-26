// Decides what happens to each fact of a session save (docs/session-saving.md has the rules in words).
// Order matters: refuse what must not be stored, drop noise, skip identical text, follow what the agent said it replaces,
// follow a topic key, ask when something looks alike, and only then add. A line is closed only when the caller names it,
// by id, by its exact text or by key.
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
import { compareStatements, keyConflict, sameSubject, type Relation } from "./compare.ts";
import { closedLine, rewriteFact } from "./lines.ts";
import { noiseReason, startsWithPronoun, vagueSubject } from "./noise.ts";
import { placeFact } from "./place.ts";
import { plainText, type Statement } from "./statement.ts";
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
  text: string;
  tag: Provenance | null;
  at: string | null;
}

export interface FactResult {
  text: string;
  action: Action;
  path: string | null;
  id: string | null;
  reason: string;
  /** The stored line this fact repeats, replaces or may replace. */
  existing?: LineView;
  /** needs_decision: every line it may replace, the likeliest first. */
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
const UNNAMED = "It does not say who or what it is about, so nobody could use it later. Send it again with the subject's name.";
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

/** Lines at least this alike are listed by the tidy when both are current. */
const LISTED_SCORE = 0.5;
export const worthListing = (rel: Relation): boolean => rel.kind === "same" || rel.kind === "richer" || (rel.kind === "ask" && rel.score >= LISTED_SCORE);

export function lineView(l: StoredLine): LineView {
  return { path: l.path, id: l.fact.id, line: l.fact.line, text: l.fact.text, tag: l.fact.tag, at: l.fact.at ?? null };
}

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
  if (!line) return { problem: "It is empty." };
  if (line.until || line.supersedes || line.supersededBy) return { problem: "Send only the fact: the server writes until, supersedes and superseded_by." };
  text = line.text;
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

/** The line says who or what it is about, so it means the same in any file. */
export function standsAlone(s: Statement): boolean {
  const first = s.items[0];
  if (!first || s.verbAt === 0 || vagueSubject(s)) return false;
  return s.items.some((i) => i.name) || (!first.value && /^(?:the\s+|a\s+|an\s+)?\p{Lu}/iu.test(s.text) && /\p{Lu}/u.test(s.text.slice(first.start, first.start + 1)));
}

const projectOf = (path: string): string | undefined => /^projects\/([^/]+)\//.exec(path)?.[1];

/** Two lines in different files can be about the same thing: both name their subject and they are not in two projects. */
export function sameScope(a: Statement, aPath: string | undefined, b: Statement, bPath: string): boolean {
  if (aPath === undefined || aPath === bPath) return true;
  const [p, q] = [projectOf(aPath), projectOf(bPath)];
  return !(p && q && p !== q) && standsAlone(a) && standsAlone(b);
}

export interface PlanOptions {
  client: string;
  view: MemoryView;
}

export function planFacts(facts: FactInput[], opts: PlanOptions): SessionPlan {
  const { view } = opts;
  const texts = new Set(facts.map((f) => plainText(f.text)));
  // Facts of one call never close each other, also when the call is repeated and the first ones are stored by then.
  for (const l of view.all()) if (l.open && texts.has(view.plainOf(l.fact))) view.protect(l);
  const separate = new Set<string>();
  const results = facts.map((f) => planFact(f, opts, separate));
  // A later fact can settle an earlier one: where it goes, or a key that came free. Plan again until a pass writes nothing,
  // so that a second identical call finds nothing to write either.
  for (let pass = 0, again = view.changed().length > 0 && facts.length > 1; again && pass < 5; pass++) {
    again = false;
    facts.forEach((f, i) => {
      const r = planFact(f, opts, separate);
      if (r.action === "added" || r.action === "merged" || r.action === "superseded") {
        again = true;
        if (results[i]!.action === "needs_decision" || results[i]!.action === "already_known") results[i] = r;
      }
    });
  }
  return { results, separate: [...separate] };
}

function planFact(input: FactInput, opts: PlanOptions, separatePairs: Set<string>): FactResult {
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
  const fresh = view.read(text);
  const separate = input.replaces?.trim().toLowerCase() === SEPARATE;
  const send = (more: Partial<NextStep["send"]>): NextStep["send"] => ({ text, tag, ...(key ? { key } : {}), ...(path ? { path } : {}), ...more });
  const ref = (l: StoredLine): string => (view.withId(l.fact.id).length > 1 ? `${l.path}#${l.fact.id}` : l.fact.id);
  const ask = (reason: string, lines: StoredLine[] = [], paths: string[] = []): FactResult => {
    const shown = lines.slice(0, 3);
    const next: NextStep[] = [
      ...shown.filter((l) => l.open).map((l) =>
        // A conclusion never closes what was said or shown, so it needs the user's word first.
        overreach(tag, l)
          ? { when: `the user confirmed it, and it takes the place of "${l.fact.text}"`, send: send({ replaces: ref(l), tag: "stated" }) }
          : { when: `it takes the place of "${l.fact.text}"`, send: send({ replaces: ref(l) }) },
      ),
      ...(lines.length > 0 ? [{ when: "it is a separate fact and both are true", send: send({ replaces: SEPARATE }) }] : []),
      ...paths.map((p) => ({ when: `it belongs in ${p}`, send: send({ path: p, ...(separate ? { replaces: SEPARATE } : {}) }) })),
    ];
    return {
      text,
      action: "needs_decision",
      path: path ?? null,
      id: null,
      reason,
      ...(shown[0] ? { existing: lineView(shown[0]), candidates: shown.map(lineView) } : {}),
      ...(paths.length > 0 ? { paths } : {}),
      ...(next.length > 0 ? { next } : {}),
    };
  };

  const noise = noiseReason(fresh);
  if (noise) return drop(noise, text);
  if (pathProblem) return ask(pathProblem);

  // What the memory already has about this.
  const names = fresh.items.flatMap((i) => (i.file ? [i.file] : []));
  const pool = new Set([...view.near(text, names), ...(key ? view.withKey(key) : [])]);
  const seen: Array<{ line: StoredLine; rel: Relation }> = [];
  for (const line of pool) {
    const stored = view.statement(line.fact);
    if (!sameScope(fresh, path, stored, line.path)) continue;
    const rel = compareStatements(fresh, stored);
    if (rel.kind !== "none") seen.push({ line, rel });
  }
  const live = seen.filter((x) => !x.line.closed);

  const target = input.replaces?.trim() && !separate ? findTarget(input.replaces.trim(), path, view) : undefined;

  /** Remembers which lines this one was said to be separate from, so that nobody is asked about them again. */
  const keepApart = (r: FactResult): FactResult => {
    if (!separate || !r.path || !r.id || (r.action !== "added" && r.action !== "already_known" && r.action !== "merged")) return r;
    const me = { path: r.path, id: r.id };
    const mine = view.linesIn(me.path).find((l) => l.fact.id === me.id);
    for (const l of [...live.filter((x) => worthListing(x.rel)).map((x) => x.line), ...(key ? view.withKey(key) : []), ...(mine?.fact.key ? view.withKey(mine.fact.key) : [])]) {
      if (l.path !== me.path || l.fact.id !== me.id) separatePairs.add(pairKey(me, { path: l.path, id: l.fact.id }));
    }
    return r;
  };

  // 1. The same text is stored already.
  const plain = plainText(text);
  const same = [...view.all()]
    .filter((l) => !l.closed && view.plainOf(l.fact) === plain && sameScope(fresh, path, view.statement(l.fact), l.path))
    .sort((a, b) => Number(b === target?.line) - Number(a === target?.line) || Number(b.path === path) - Number(a.path === path) || rank(b.fact.tag) - rank(a.fact.tag))[0];
  if (same) {
    if (!target?.line || target.line === same) return keepApart(repeat(same, target?.line === same, { text, tag, key, view }));
    return replaceWithStored(target.line, same, { text, view });
  }
  if (startsWithPronoun(text)) return ask(UNNAMED);

  // 2. The agent says which line it replaces.
  if (target) {
    if (!target.line) return ask(target.problem, target.also);
    if (overreach(tag, target.line)) return ask(`The line it would replace is [${target.line.fact.tag}] and this one is only [inferred]. If the user confirmed it, call again with the tag "stated".`, [target.line]);
    const fuller = seen.some((x) => x.line === target.line && x.rel.kind === "richer");
    return supersede(target.line, { text, tag, key, client, view }, "you named the line it replaces", fuller ? "merged" : "superseded") ?? ask("That line could not be closed safely. Use memory_supersede or memory_str_replace on it.", [target.line]);
  }

  // 3. It is stored with a start date that has not come yet.
  const planned = separate ? undefined : [...view.all()].find((l) => l.starts && view.plainOf(l.fact) === plain && sameScope(fresh, path, view.statement(l.fact), l.path));
  if (planned) {
    return { text, action: "already_known", path: planned.path, id: planned.fact.id, existing: lineView(planned), reason: `The memory already has this, and it starts on ${planned.starts}. If it is true now, call again with replaces "none".` };
  }

  // It was true once and has been replaced since: probably an old value.
  const past = seen.find((x) => x.line.closed && x.rel.kind === "same" && x.rel.exact);
  if (past && !separate) {
    if (past.line.starts) return ask(`The memory seems to have this already, and it starts on ${past.line.starts}. If it is the same thing, leave it out.`, [past.line]);
    const next = successor(past.line, view);
    return ask(
      `The memory had this and it ended${past.line.fact.until ? ` on ${past.line.fact.until}` : ""}${next ? ", replaced by the line shown" : ""}. If it is true again, call again with replaces set to ${next ? next.fact.id : '"none"'}; if you read it in an old source, leave it out.`,
      next ? [next] : [past.line],
    );
  }

  // 4. The same topic key as one current line of the same file.
  if (key && !separate) {
    const all = view.withKey(key).filter((l) => l.path === path || sameScope(fresh, path, view.statement(l.fact), l.path));
    const holders = path && all.some((l) => l.path === path) ? all.filter((l) => l.path === path) : all;
    if (holders.length > 1) return ask(`Several current lines have the key ${key}. ${HOW}`, holders);
    const holder = holders[0];
    if (holder) {
      const block = blocked(holder, tag, path) ?? keyConflict(fresh, view.statement(holder.fact));
      if (block) return ask(`${key} already has a current value, and ${block}. ${HOW}`, [holder]);
      return supersede(holder, { text, tag, key, client, view }, `it has the same key (${key})`) ?? ask(`${key} already has a current value that could not be closed safely. ${HOW}`, [holder]);
    }
  }

  // 5. Close enough to a current line that adding it might leave two answers. Two different keys are two attributes.
  if (!separate) {
    const alike = live
      .filter((x) => !(key && x.line.fact.key && x.line.fact.key !== key))
      .map((x) => ({ line: x.line, ...(x.rel.kind === "ask" ? x.rel : { why: x.rel.kind === "same" ? "a stored line seems to say this already" : "it seems to add detail to a stored line", score: 1 }) }))
      .sort((a, b) => b.score - a.score);
    if (alike[0]) return ask(`It may update or repeat a stored line: ${alike[0].why}. ${HOW}`, alike.map((x) => x.line));
  }

  // 6. New.
  let why = "";
  if (!path) {
    if (vagueSubject(fresh)) return ask(UNNAMED);
    const beside = separate ? live.find((x) => worthListing(x.rel) && sameSubject(fresh, view.statement(x.line.fact)) === "yes")?.line.path : undefined;
    const found = placeFact(fresh, key, view);
    // "none" settles it: with no better place, it goes where the line it was compared with is.
    const place = found.path === null && beside ? { path: beside, why: "next to the line it was compared with" } : found;
    if (place.path === null) {
      return ask(`It is new, but ${place.why}. Call again with only this fact${separate ? ', replaces "none"' : ""} and a path${place.options.length > 0 ? "" : ', e.g. "people/<name>.md", "areas/<name>.md" or "topics/<name>.md"'}.`, [], place.options);
    }
    path = place.path;
    why = ` (${place.why})`;
    const strict = refusal(scanned, path);
    if (strict) return drop(strict, WITHHELD);
  }
  const added = add(path, why, { text, tag, key, client, view });
  return added ? keepApart(added) : ask(`${path} cannot take another line: it is full, or a code block in it is not closed. Choose another path.`);
}

const overreach = (tag: Provenance, line: StoredLine): boolean => tag === "inferred" && rank(line.fact.tag) > rank(tag);

/** Why a line must not be closed without the agent saying so. */
function blocked(line: StoredLine, tag: Provenance, path?: string): string | undefined {
  const f = line.fact;
  if (line.fresh) return "it is another fact of this same call, so the two disagree";
  if (!line.open) return `it already has ${f.supersededBy ? "a planned change" : "an end date"}`;
  if (!f.tag) return "the stored line has no [stated], [observed] or [inferred] tag";
  if (rank(tag) < rank(f.tag)) return `the stored line is [${f.tag}] and this one only [${tag}]`;
  if (path !== undefined && path !== line.path) return `it is in ${line.path}, not ${path}`;
  if (scanPrivacy(f.text, { path: line.path }).length > 0) return "the stored line was flagged by the safety filter";
  return undefined;
}

function findTarget(ref: string, path: string | undefined, view: MemoryView): { line?: StoredLine; problem: string; also: StoredLine[] } {
  const m = /^(?:(.+\.md)#)?(?:id:)?(L[0-9a-z]{4,16}(?:-\d{1,4})?)$/.exec(ref);
  const matches = m ? view.withId(m[2]!).filter((l) => !m[1] || l.path === m[1]) : [...view.all()].filter((l) => l.open && view.plainOf(l.fact) === plainText(ref));
  const open = matches.filter((l) => l.open);
  const here = open.filter((l) => l.path === path);
  const chosen = here.length === 1 ? here : open;
  if (chosen.length === 1) return { line: chosen[0]!, problem: "", also: [] };
  if (chosen.length > 1) return { problem: 'That id is in more than one file. Write it as "<path>#<id>".', also: chosen };
  const closed = matches[0];
  if (closed?.starts) return { problem: `The line named in replaces starts on ${closed.starts}. Change a planned line with memory_str_replace, or call again with replaces "none" to add this as a new fact.`, also: [closed] };
  if (closed) {
    const next = successor(closed, view);
    return { problem: `The line named in replaces is no longer current${next ? "; the line shown took its place. Call again with its id if this fact replaces that" : '. Call again with replaces "none" to add this as a new fact'}.`, also: next ? [next] : [closed] };
  }
  return { problem: "No line has the id given in replaces. Use the id shown in candidates, or by memory_search.", also: [] };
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
  const key = line.open && stored.tag !== null && f.key && !stored.key && f.view.withKey(f.key).length === 0 ? f.key : undefined;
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

/** The new fact is already stored as `keep`, and the agent says it replaces another line: close that one. */
function replaceWithStored(old: StoredLine, keep: StoredLine, f: { text: string; view: MemoryView }): FactResult {
  const weaker = rank(keep.fact.tag) < rank(old.fact.tag);
  if (weaker || !closeInto(old, keep, f.view)) {
    return {
      text: f.text,
      action: "needs_decision",
      path: keep.path,
      id: null,
      reason: `The memory already has this fact, but the line it should replace ${weaker ? `is [${old.fact.tag}] and the stored one only [${keep.fact.tag}]` : "could not be closed safely"}. Use memory_supersede or memory_str_replace if the old line is wrong.`,
      existing: lineView(old),
      candidates: [lineView(old)],
    };
  }
  f.view.draft(old.path).stamp(f.view.today, null);
  f.view.reload(old.path);
  return { text: f.text, action: "superseded", path: keep.path, id: keep.fact.id, reason: `Already stored; the line it replaces is now closed on ${f.view.today}.`, existing: lineView(old) };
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

function supersede(old: StoredLine, f: NewFact, why: string, action: "superseded" | "merged" = "superseded"): FactResult | null {
  const { view } = f;
  if (!old.open || !old.fact.tag) return null;
  if (overreach(f.tag, old)) return null;
  const refused = refusal(f.text, old.path);
  if (refused) return { text: WITHHELD, action: "dropped", path: null, id: null, reason: refused };
  // The old line's key stays with the value; a new key is used only if no other current line has it.
  const key = old.fact.key ?? (f.key && view.withKey(f.key).filter((l) => l.path === old.path && l !== old).length === 0 ? f.key : undefined);
  const d = view.draft(old.path);
  const { id, explicit } = freeId(f.text, view.today, d.facts());
  const closed = closedLine(old.fact, view.today, id, key);
  const line =
    (/^\s*/.exec(old.fact.raw)?.[0] ?? "") +
    formatFactLine(f.text, f.tag, { by: f.client, at: view.today, ...(explicit ? { id } : {}), ...(key ? { key } : {}), from: view.today, supersedes: old.fact.id });
  if (!closed || Math.max(closed.length, line.length) > LIMITS.maxLineChars) return null;
  const undo = d.checkpoint();
  d.replace(old.fact.line, closed);
  d.insertAfter(old.fact.line, line);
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
  return { text: f.text, action, path: old.path, id, reason: `${action === "merged" ? "Merged" : "Replaced"} the line shown: ${why}. The old line stays as history.`, existing: before };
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
  return { text: f.text, action: "added", path, id, reason: isNew ? `New fact, in a new file${why}.` : `New fact${why}.${taken ? ` Stored without the key ${f.key}, which another current line has.` : ""}` };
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
