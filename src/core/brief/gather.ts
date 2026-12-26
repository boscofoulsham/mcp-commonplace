// Scores every current line for one task. Each signal is deterministic and weak on its own:
// searches (whole task, its parts, the caller's other phrasings, associated words), files the task
// names, all lines of the best files, and one hop to people and projects named in the facts found.
import { tokenise } from "../search.ts";
import { entryKind, projectNameOf } from "../paths.ts";
import type { Embedder, RetrievalDeps, RetrievalDoc, Snapshot } from "../types.ts";
import { phraseOf, searchMemory } from "../retrieval/index.ts";
import { documentsToRead } from "./documents.ts";
import { isPastSection, oneLine, projectOf, type FileInfo, type LineIndex, type LogLine } from "./lines.ts";
import { haystack, isAgentRule, isRule, namedIn, namePhrase, otherWords, properNameIn, repoName, subjectOf, taskQueries, UNSPACED, type NameHaystack, type NamePhrase, type TaskQuery } from "./words.ts";
import type { BriefRequest, ToRead } from "./types.ts";

export type Group = "rule" | "preference" | "user" | "lesson" | "fact";

export interface Candidate {
  doc: RetrievalDoc;
  group: Group;
  value: number;
  why: string;
  /** Close to the task itself, not only to something the task led to. */
  direct: boolean;
  /** 0 to 1: how well the line itself matches the task. */
  match: number;
  /** Set by the user in the root preferences.md or profile.md, which speak for every task. Not judged by its words in preferences.md. */
  own?: boolean;
}

export interface Gathered {
  /** Every line worth considering, best first. */
  candidates: Candidate[];
  /** Files by how well they fit the task, best first; standing files are not in it. */
  files: { file: FileInfo; fit: number }[];
  /** Whether the guidance in this file is for this task: outside any project, or in one the task is about. */
  applies: (path: string) => boolean;
  /** The newest line of each log among the files that fit best, most important first. A brief shows them all if it can. */
  newest: RetrievalDoc[];
  /** Lines of the log that the task, also, repo or project names, newest first. Empty when they name none. */
  latest: RetrievalDoc[];
  /** Saved documents and stored files that match, best first. */
  toRead: ToRead[];
  /** False when no search and no file name matched the task. */
  matched: boolean;
  notes: string[];
}

/** Tuned on bench/brief-dev only; docs/brief.md says what each does. */
export const WEIGHTS = Object.freeze({
  /** A file the task names, a file whose lines match, a file whose description matches. */
  fileName: 1,
  fileLines: 0.9,
  fileDescription: 0.35,
  /** An everyday word as alias counts this much of a proper name; so does a sibling of a named project file. */
  commonName: 0.65,
  sibling: 0.3,
  /** A line's value: its file's fit, its own match, and a bonus for being addressed as a rule. */
  lineFile: 0.27,
  lineNamed: 0.17,
  lineMatch: 0.65,
  ruleInFile: 0.08,
  /** A line elsewhere that names someone or something the task names. */
  mention: 0.45,
  /** Words taken from the best lines, searched in a second round. */
  feedback: 0.55,
  /** A line with a topic key holds a value somebody tracks. */
  tracked: 0.04,
  hop: 0.3,
  hopMatch: 0.5,
  /** The best two files are given whole when they fit this well (share of the best fit). */
  mainFit: 0.45,
  /** Each further line from one file is worth a little less, so one long file cannot fill the brief. */
  fileFade: 0.02,
});

/** A line below this is not worth the tokens, even when there is room. */
export const FLOOR = 0.26;
const SEARCH_DEPTH = 100;
const HOP_FROM = 25;
const HOP_FILES = 4;
const HOP_LINES = 3;
/** A preference that matches the task this well, and names a memory file, brings in that file's best lines. */
const POINTER_MATCH = 0.2;
const POINTER_LINES = 4;

export function isPreferences(path: string): boolean {
  return path === "preferences.md" || /^projects\/[^/]+\/preferences\.md$/.test(path);
}

export function isLessons(path: string): boolean {
  return /(?:^|[/-])lessons(?:-[a-z0-9-]+)?\.md$/.test(path);
}

/** Files that hold what the user wants in general. A line of theirs is never dropped without a word (see leftOut in index.ts). */
export function isGuidance(path: string): boolean {
  return isStanding(path) || isPreferences(path);
}

export function isStanding(path: string): boolean {
  return path === "profile.md" || path === "preferences.md" || isLessons(path);
}

interface Matches {
  /** 0 to 1 per line or file-level entry. */
  match: Map<RetrievalDoc, number>;
  /** Best raw keyword score of any query, the shared scale. */
  top: number;
  notes: string[];
  /** The same for each phrasing alone (see TaskQuery.phrase). */
  alone: Map<number, Map<RetrievalDoc, number>>;
}

/** With fewer hits than this the middle one says nothing about what an unrelated line scores. */
const FEW_HITS = 8;
/** Then these stand in: about what embedding models give an unrelated line, and how far above it a clear match is. */
const FEW_HITS_BASE = 0.5;
const FEW_HITS_SPAN = 0.3;

/** What the best lines talk about that the task did not say: "updates lead with ARR and burn" points at both numbers. */
const FEEDBACK_LINES = 4;

/** One search per line, so the two words that matter are not lost among ten from unrelated lines. */
function feedbackQueries(index: LineIndex, match: Map<RetrievalDoc, number>, said: Set<string>): TaskQuery[] {
  return [...match]
    .filter(([d, m]) => m >= 0.5 && !isStanding(d.path) && index.prepared.has(d))
    .sort((a, b) => b[1] - a[1] || byId(a[0], b[0]))
    .slice(0, FEEDBACK_LINES)
    .map(([d, m]) => {
      // A word in this line alone leads nowhere else.
      const terms = [...index.prepared.get(d)!.content].filter((t) => !said.has(t) && (index.postings.get(t)?.length ?? 0) >= 2);
      return { text: terms.join(" "), weight: WEIGHTS.feedback * m, semantic: false };
    })
    .filter((q) => q.text !== "");
}

async function runQueries(
  snapshot: Snapshot,
  index: LineIndex,
  queries: TaskQuery[],
  deps: RetrievalDeps | undefined,
  now: Date,
  before: Matches = { match: new Map(), top: 0, notes: [], alone: new Map() },
  everything = false,
): Promise<Matches> {
  // Every line must come back as itself, so no folding: the brief has its own rules for old and new values.
  // No reranker: it scores one query against 20 lines, while a brief merges many queries and needs whole files.
  const semantic = deps?.embedder && deps.index ? { embedder: deps.embedder, index: deps.index, ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}) } : undefined;
  const outcomes = await Promise.all(
    queries.map(async (q) => ({
      q,
      out: await searchMemory(snapshot, { text: q.text, limit: SEARCH_DEPTH, now, ...(everything ? {} : { kinds: ["memory"] }) }, q.semantic ? semantic : undefined, { relateLines: false, ...(everything ? { maxPerEntry: 1 } : {}) }),
    })),
  );
  const notes = outcomes.some(({ out }) => out.degraded) ? ["Search by meaning failed, so this brief used keywords only."] : [];
  // Raw BM25 scores share one scale across queries, so a part that matches rare words outranks one that
  // matches common ones. Rank fusion would hide that.
  const top = Math.max(before.top, ...outcomes.flatMap(({ out }) => out.results.map((r) => r.channels.lexical?.score ?? 0)));
  const { match, alone } = before;
  const raise = (found: RetrievalDoc, v: number): void => {
    const doc = index.shownAs.get(found) ?? found;
    const have = match.get(doc) ?? 0;
    // The best query decides; agreement between queries adds a little.
    match.set(doc, Math.min(1, Math.max(have, v) + 0.1 * Math.min(have, v)));
  };
  for (const { q, out } of outcomes) {
    const byPhrase = q.phrase === undefined ? undefined : (alone.get(q.phrase) ?? new Map<RetrievalDoc, number>());
    if (byPhrase) alone.set(q.phrase!, byPhrase);
    const cosines = out.results.map((r) => r.channels.dense?.score).filter((s) => s !== undefined);
    const own = Math.max(...out.results.map((r) => r.channels.lexical?.score ?? 0));
    const few = cosines.length < FEW_HITS;
    const usual = few ? FEW_HITS_BASE : [...cosines].sort((a, b) => a - b)[Math.floor(cosines.length / 2)]!;
    const span = few ? FEW_HITS_SPAN : Math.max(...cosines) - usual;
    for (const r of out.results) {
      const raw = r.channels.lexical?.score ?? 0;
      const lexical = raw > 0 ? (0.6 * raw) / top + (0.4 * raw) / own : 0;
      const dense = r.channels.dense && span > 0 ? Math.min(1, Math.max(0, (r.channels.dense.score - usual) / span)) : 0;
      const v = Math.max(lexical, 0.75 * dense, 0.6 * lexical + 0.5 * dense);
      if (v > 0) raise(r.doc, q.weight * Math.min(1, v));
      const doc = index.shownAs.get(r.doc) ?? r.doc;
      if (byPhrase) byPhrase.set(doc, Math.max(byPhrase.get(doc) ?? 0, Math.min(1, v)));
    }
  }
  return { match, top, alone, notes: [...before.notes, ...notes] };
}

/** Asks the model once for a text that several searches use. */
function embedOnce(embedder: Embedder): Embedder {
  const done = new Map<string, Promise<Float32Array[]>>();
  return {
    model: embedder.model,
    dimensions: embedder.dimensions,
    embed: (texts, kind) => {
      const key = JSON.stringify([kind, texts]);
      const have = done.get(key) ?? embedder.embed(texts, kind);
      done.set(key, have);
      return have;
    },
  };
}

/** Shared character pairs for text without spaces between words, which word search cannot split. */
function addUnspacedMatches(task: string, index: LineIndex, match: Map<RetrievalDoc, number>): void {
  if (!UNSPACED.test(task)) return;
  const pairs = (s: string): Set<string> => {
    const out = new Set<string>();
    const chars = [...s];
    for (let i = 0; i + 1 < chars.length; i++) if (UNSPACED.test(chars[i]!) && UNSPACED.test(chars[i + 1]!)) out.add(chars[i]! + chars[i + 1]!);
    return out;
  };
  const want = pairs(task.slice(0, 2000));
  if (want.size === 0) return;
  for (const doc of index.prepared.keys()) {
    if (!UNSPACED.test(doc.text)) continue;
    const have = pairs(doc.text);
    let shared = 0;
    for (const p of have) if (want.has(p)) shared++;
    if (shared > 0) match.set(doc, Math.max(match.get(doc) ?? 0, Math.min(1, (1.5 * shared) / Math.min(want.size, have.size))));
  }
}

export function byId(a: RetrievalDoc, b: RetrievalDoc): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line;
}

/** Said by the user, or written by hand without a tag; not something an agent concluded. */
function setByUser(d: RetrievalDoc): boolean {
  return d.tag === "stated" || d.tag === null;
}

/** Small nudges that only order lines of about equal worth. Age is not one: an old line is not a wrong line. */
function quality(d: RetrievalDoc): number {
  const tag = d.tag === "stated" ? 0.02 : d.tag === "inferred" ? -0.04 : 0;
  const past = isPastSection(d.section) ? -0.06 : 0;
  return tag + past;
}

/** Lines in other files that name a person or project the task names. BM25 ranks them far below that person's own file. */
function addMentions(task: NameHaystack, index: LineIndex, match: Map<RetrievalDoc, number>): void {
  for (const file of index.files.values()) {
    const named = file.names.filter((n) => !n.common && namedIn(task, n));
    if (named.length === 0) continue;
    const weight = WEIGHTS.mention * Math.max(...named.map((n) => index.specificity(n, file.path)));
    const names = file.names.filter((n) => !n.common);
    for (const d of index.prepared.keys()) {
      if (d.path !== file.path && (match.get(d) ?? 0) < weight && names.some((n) => properNameIn(d.text, n))) match.set(d, weight);
    }
  }
}

/** The files that hold a project's name and aliases. */
function speaksForProject(path: string): boolean {
  return /^projects\/[^/]+\/(?:profile|index|overview)\.md$/.test(path);
}

/** The project the caller means: exactly its folder, name or alias, or the one whose name is part of what was given. */
function findProject(index: LineIndex, given: string): { path: string | null; note?: string } {
  const names = new Map<string, string[]>();
  for (const f of index.files.values()) {
    const p = projectOf(f.path);
    if (!p) continue;
    const own = names.get(p) ?? [p.split("/")[1]!];
    // Only these files speak for the project. projects/harbour/areas/website.md does not make it "website".
    if (speaksForProject(f.path)) own.push(f.doc.fileName, ...f.doc.aliases);
    names.set(p, own);
  }
  const wanted = phraseOf(given);
  const exact = [...names].filter(([, own]) => own.some((n) => phraseOf(n) === wanted)).map(([p]) => p);
  const text = haystack(given.replace(/[-_]+/g, " "));
  const partial = [...names].flatMap(([p, own]) => {
    const longest = own.map((n) => namePhrase(n.replace(/[-_]+/g, " "))).filter((n) => n !== null && namedIn(text, n)).map((n) => n!.phrase).sort((a, b) => b.length - a.length)[0];
    return longest ? [{ p, longest }] : [];
  });
  // "Harbour app site" means "Harbour app", not "Harbour".
  const best = partial.filter((x) => !partial.some((y) => y.p !== x.p && y.longest !== x.longest && ` ${y.longest} `.includes(` ${x.longest} `))).map((x) => x.p);
  const found = exact.length > 0 ? exact : best;
  const shown = oneLine(given, 80);
  if (found.length > 1) return { path: null, note: `"${shown}" fits several projects (${found.slice(0, 5).join(", ")}), so none was used: give one of them.` };
  if (found.length === 0) return { path: null, note: `No project called "${shown}" in memory.` };
  return exact.length > 0 ? { path: found[0]! } : { path: found[0]!, note: `No project is called exactly "${shown}": this brief uses ${found[0]!}.` };
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Files looked at for logs: the best for all phrasings together, for the task alone, and for each other phrasing alone. */
const LOG_FILES = { all: 4, task: 3, phrasing: 2 };
/** Logs that are named, or belong to a named project, whose newest line is shown whether or not their files fit best. */
const NAMED_LOGS = 3;
/** What the newest line of a log is worth. */
const NEWEST = 0.55;

/**
 * Where things stand is in the newest line of a log, and no rule about names can say for certain which log is meant.
 * So the newest line of every log among the best files counts, and a name only adds more lines of that one log.
 * The best files change when a caller adds phrasings, which is why each phrasing has its own.
 */
function logsFor(req: BriefRequest, index: LineIndex, fits: { file: FileInfo; fit: number }[], alone: Matches["alone"], project: string | null): { newest: RetrievalDoc[]; named: FileInfo | undefined } {
  const files = [...index.files.values()].filter((f) => !isGuidance(f.path));
  const fitOf = new Map(fits.map((f) => [f.file, f.fit]));
  const byFit = (a: FileInfo, b: FileInfo): number => (fitOf.get(b) ?? 0) - (fitOf.get(a) ?? 0) || byId(a.doc, b.doc);
  const phrasings = [req.task, ...req.also, ...hintsOf(req)];
  const best = phrasings.map((text, k) => {
    const match = alone.get(k) ?? new Map<RetrievalDoc, number>();
    const said = haystack(text);
    return files
      .map((file) => {
        const named = Math.max(0, ...file.names.map((n) => (namedIn(said, n) ? index.specificity(n, file.path) * (n.common ? WEIGHTS.commonName : 1) : 0)));
        return { file, fit: fitFrom(named, file, match) };
      })
      .filter((f) => f.fit > 0)
      .sort((a, b) => b.fit - a.fit || byId(a.file.doc, b.file.doc))
      .map((f) => f.file);
  });
  const overall = fits.map((f) => f.file).filter((f) => !isGuidance(f.path)).slice(0, LOG_FILES.all);
  // The best of each comes before the second best of any: what a caller says in `also` is often the only clear part.
  const top = new Set([...best[0]!.slice(0, 1), ...best.slice(1).flatMap((b) => b.slice(0, 1)), ...best[0]!.slice(1, LOG_FILES.task), ...overall, ...best.slice(1).flatMap((b) => b.slice(1, LOG_FILES.phrasing))]);

  const texts = phrasings.map((t) => ({ hay: haystack(t), words: new Set(tokenise(t)) }));
  const score = (says: (t: (typeof texts)[number]) => boolean, words: number): number => {
    const k = texts.findIndex(says);
    return k < 0 ? 0 : k === 0 ? 100 + words : words;
  };
  /** 100 for a name in the task itself, and how many words the name has, if a phrasing says them all, in any order; else 0. A name of one word may be an everyday word: `fitsText` decides. */
  const says = (n: NamePhrase, fitsText: (name: string[], text: Set<string>) => boolean): number => {
    if (n.exactCase || UNSPACED.test(n.raw)) return score((t) => namedIn(t.hay, n), 1);
    const about = subjectOf(n.phrase);
    return about.length === 0 ? 0 : score((t) => about.every((w) => t.words.has(w)) && (about.length > 1 || fitsText(about, t.words)), about.length);
  };
  // "Which weather app should I use?" does not mean areas/app.md: nothing in it is about the weather.
  const isAbout = (file: FileInfo) => (name: string[], text: Set<string>): boolean => {
    const others = otherWords(text, name);
    return top.has(file) && (others.length === 0 || others.some((w) => file.lines.some((d) => index.prepared.get(d)!.set.has(w))));
  };
  // A project's folder name is a name of all its files, so it does not tell which of its logs is meant.
  const ownNames = (f: FileInfo): NamePhrase[] => {
    const folder = projectNameOf(f.path, f.doc.fileName);
    const shared = folder && namePhrase(folder.replaceAll("-", " "))?.phrase;
    return f.names.filter((n) => n.phrase !== shared);
  };
  const projects = new Set<string>(project ? [project] : []);
  for (const file of files) {
    const p = projectOf(file.path);
    if (!p || projects.has(p)) continue;
    const slug = namePhrase(p.split("/")[1]!.replace(/[-_]+/g, " "));
    if ([...(slug ? [slug] : []), ...(speaksForProject(file.path) ? file.names : [])].some((n) => says(n, () => true) > 0)) projects.add(p);
  }
  const logs = files.filter((f) => f.log() !== null).sort(byFit);
  const newestOf = (f: FileInfo): LogLine => f.log()![0]!;
  // A long log is continued in "paint-log-2.md": where it stands is in the part written last.
  const series = (f: FileInfo): string => f.path.replace(/(?:-\d+)?\.md$/, "");
  const lastPart = (f: FileInfo): FileInfo => logs.filter((l) => series(l) === series(f)).reduce((a, b) => (newestOf(b).when > newestOf(a).when ? b : a), f);
  /** How many words of the log's own names were said. A word of the task itself counts more than any number of others. */
  const shared = (f: FileInfo): number => {
    const about = [...new Set(ownNames(f).flatMap((n) => subjectOf(n.phrase)))];
    return about.filter((w) => texts[0]!.words.has(w)).length * 100 + about.filter((w) => texts.some((t) => t.words.has(w))).length;
  };
  // "The paint in the boat shop" is the paint log of the boat shop, not its general log, and of a project's logs it is
  // the one whose own name was said. Of equals, a log that was named in full, then the one written last.
  const named = logs
    .map((file) => ({ file, full: Math.max(0, ...ownNames(file).map((n) => says(n, isAbout(file)))), shared: shared(file) }))
    .filter((f) => f.full > 0 || projects.has(projectOf(f.file.path) ?? ""))
    .sort((a, b) => Math.floor(b.full / 100) - Math.floor(a.full / 100) || b.shared - a.shared || b.full - a.full || (a.full > 0 ? compare(newestOf(b.file).when, newestOf(a.file).when) : 0))
    .map((f) => f.file);
  const first = named[0] && lastPart(named[0]);
  const chosen = new Set([...named.slice(0, NAMED_LOGS), ...[...top].filter((f) => f.log() !== null)].map(lastPart));
  return { newest: [...chosen].map((f) => newestOf(f).doc), named: first };
}

/** The repo and the project as words, in the order taskQueries numbers them. */
function hintsOf(req: BriefRequest): string[] {
  return [req.project ?? "", repoName(req.repo ?? "")].filter((s) => s !== "").map((s) => s.replace(/[-_]+/g, " "));
}

/** How well a file fits: its name, its three best lines, and its description. */
function fitFrom(named: number, file: FileInfo, match: Map<RetrievalDoc, number>): number {
  const best = file.lines.map((d) => match.get(d) ?? 0).sort((a, b) => b - a);
  const lines = ((best[0] ?? 0) + 0.5 * (best[1] ?? 0) + 0.25 * (best[2] ?? 0)) / 1.75;
  return WEIGHTS.fileName * named + WEIGHTS.fileLines * lines + WEIGHTS.fileDescription * (match.get(file.doc) ?? 0);
}

export async function gather(
  snapshot: Snapshot,
  index: LineIndex,
  req: BriefRequest,
  given: RetrievalDeps | undefined,
  now: Date,
): Promise<Gathered> {
  const deps = given?.embedder ? { ...given, embedder: embedOnce(given.embedder) } : given;
  const queries = taskQueries(req.task, req.also, hintsOf(req), index.idf);
  // Facts are searched on their own, so a long transcript takes no place from them. Documents are searched
  // together with the facts, which puts both on one scale: one that shares a common word with the task stays out.
  const hasDocuments = snapshot.files.some((f) => !["memory", null].includes(entryKind(f.path)));
  const [first, all] = await Promise.all([
    runQueries(snapshot, index, queries, deps, now),
    hasDocuments ? runQueries(snapshot, index, queries, deps, now, undefined, true) : undefined,
  ]);
  const toRead = all ? documentsToRead(snapshot, now, all.match, [req.task, ...req.also].join(" \n "), index.idf) : [];
  addMentions(haystack(req.task), index, first.match);
  const asked = new Map(first.match);
  const more = feedbackQueries(index, first.match, new Set(queries.flatMap((q) => tokenise(q.text))));
  const { match, notes } = more.length > 0 ? await runQueries(snapshot, index, more, first.notes.length > 0 ? undefined : deps, now, first) : first;
  addUnspacedMatches(req.task, index, match);

  // Which files is this about?
  const inTask = haystack(req.task);
  const repo = repoName(req.repo ?? "").replace(/[-_]+/g, " ");
  const inAlso = haystack([...req.also, repo].join(" \n "));
  // The project input names files outside projects too, but never a file inside another project.
  const inProject = haystack((req.project ?? "").replace(/[-_]+/g, " "));
  const { path: project, note } = req.project ? findProject(index, req.project) : { path: null };
  if (note) notes.push(note);
  // How strongly the task names each file.
  const nameHit = new Map<FileInfo, number>();
  const projects = new Map<string, number>();
  for (const file of index.files.values()) {
    let named = 0;
    for (const n of file.names) {
      const weight = index.specificity(n, file.path) * (n.common ? WEIGHTS.commonName : 1);
      if (namedIn(inTask, n)) named = Math.max(named, weight);
      else if (namedIn(inAlso, n) || (projectOf(file.path) === null && namedIn(inProject, n))) named = Math.max(named, 0.8 * weight);
    }
    const p = projectOf(file.path);
    if (project && p === project) named = Math.max(named, file.path === `${project}profile.md` ? 1 : 0.8);
    nameHit.set(file, named);
    if (p) projects.set(p, Math.max(projects.get(p) ?? 0, named));
  }
  const fits: { file: FileInfo; fit: number }[] = [];
  for (const file of index.files.values()) {
    if (isStanding(file.path)) continue;
    const named = Math.max(nameHit.get(file) ?? 0, WEIGHTS.sibling * (projects.get(projectOf(file.path) ?? "") ?? 0));
    const fit = fitFrom(named, file, match);
    if (fit > 0) fits.push({ file, fit });
  }
  fits.sort((a, b) => b.fit - a.fit || byId(a.file.doc, b.file.doc));
  const bestFit = fits[0]?.fit ?? 0;
  // A weak best file is not made strong by being best: below this, fits are not scaled up.
  const scale = Math.max(bestFit, 0.9);

  // Without a project input, the best two files say which projects this is about. With one, only it and what the task names count.
  const about = new Set(
    req.project
      ? [project, ...[...index.files.values()].filter((f) => f.names.some((n) => namedIn(inTask, n))).map((f) => projectOf(f.path))]
      : fits.slice(0, 2).map((f) => projectOf(f.file.path)),
  );
  const applies = (path: string): boolean => projectOf(path) === null || about.has(projectOf(path));

  const out = new Map<RetrievalDoc, Candidate>();
  const main = new Set(fits.slice(0, 2).filter((f) => f.fit >= WEIGHTS.mainFit * scale).map((f) => f.file.path));
  const offer = (doc: RetrievalDoc, group: Group, value: number, why: string): void => {
    const have = out.get(doc);
    const direct = main.has(doc.path) || (asked.get(doc) ?? 0) >= 0.35;
    const own = setByUser(doc) && (doc.path === "preferences.md" || (doc.path === "profile.md" && (have?.group ?? group) === "rule"));
    if (!have || value > have.value) out.set(doc, { doc, group: have?.group ?? group, value, why: have && have.group !== group ? have.why : why, direct, match: match.get(doc) ?? 0, ...(own ? { own } : {}) });
  };

  // Always-on material first, so a preference stays a preference however it is found later.
  for (const file of index.files.values()) {
    const { path } = file;
    if (isPreferences(path) && applies(path)) {
      for (const d of file.lines) {
        const m = match.get(d) ?? 0;
        if (setByUser(d) && isRule(d.text)) offer(d, "rule", 0.8 + 0.2 * m + quality(d), "standing rule");
        else offer(d, "preference", Math.max(FLOOR, 0.3 + 0.5 * m + quality(d)), "how the user likes work done");
      }
    } else if (path === "profile.md") {
      file.lines.forEach((d, i) => {
        const m = match.get(d) ?? 0;
        if (setByUser(d) && isRule(d.text)) offer(d, "rule", 0.8 + 0.2 * m + quality(d), "standing rule");
        else offer(d, "user", Math.max(setByUser(d) ? FLOOR : 0, (i === 0 ? 0.6 : 0.16) + 0.6 * m + quality(d)), i === 0 ? "who the user is" : "about the user");
      });
    } else if (isLessons(path)) {
      for (const d of file.lines) {
        // What an agent concluded is a lesson; what the user said must be done is a rule wherever it was filed.
        if (setByUser(d) && isRule(d.text)) {
          offer(d, "rule", 0.7 + 0.2 * (match.get(d) ?? 0) + quality(d), "standing rule for agents");
          continue;
        }
        // The brief already holds what "read profile.md first" asks for.
        const redundant = /\b(?:profile|preferences)\.md\b/.test(d.text) ? -0.3 : 0;
        // What the user said is shown whenever there is room: it may be a rule in words isRule does not know.
        const least = setByUser(d) && applies(path) ? FLOOR : 0;
        offer(d, "lesson", Math.max(least, (isRule(d.text) ? 0.26 : 0.2) + 0.6 * (match.get(d) ?? 0) + quality(d) + redundant), "lesson from earlier agent work");
      }
    } else {
      for (const d of file.lines) {
        if (setByUser(d) && isAgentRule(d.text)) offer(d, "rule", 0.7 + 0.2 * (match.get(d) ?? 0) + quality(d), "standing rule for agents");
      }
    }
  }

  // "Before writing in my name, read topics/voice.md": the rule is of no use without the file it names.
  for (const c of [...out.values()].filter((x) => x.own && (match.get(x.doc) ?? 0) >= POINTER_MATCH)) {
    for (const [name] of c.doc.text.matchAll(/[\w./-]+\.md\b/g)) {
      const file = index.files.get(name.replace(/^\.?\//, ""));
      if (!file || isGuidance(file.path)) continue;
      file.lines
        .map((d) => ({ d, v: 0.45 + 0.3 * (match.get(c.doc) ?? 0) + 0.3 * (match.get(d) ?? 0) + quality(d) }))
        .sort((a, b) => b.v - a.v || a.d.line - b.d.line)
        .slice(0, POINTER_LINES)
        .forEach(({ d, v }) => offer(d, "fact", v, `in the file that ${c.doc.path}:${c.doc.line} names`));
    }
  }

  fits.forEach(({ file, fit }, rank) => {
    const fw = fit / scale;
    const scored = file.lines.map((d) => {
      const m = match.get(d) ?? 0;
      const rule = isRule(d.text) ? WEIGHTS.ruleInFile * fw : 0;
      return { d, m, v: WEIGHTS.lineFile * fw ** 1.5 + WEIGHTS.lineNamed * (nameHit.get(file) ?? 0) + WEIGHTS.lineMatch * m + rule + (d.key ? WEIGHTS.tracked : 0) + quality(d) };
    });
    scored.sort((a, b) => b.v - a.v || a.d.line - b.d.line);
    scored.forEach(({ d, m, v }, i) => {
      const why = rank < 2 ? (m >= 0.4 ? "matches the task, in a best-matching file" : "in a best-matching file") : "matches the task";
      const faded = v / (1 + WEIGHTS.fileFade * i);
      // A best file is read whole when there is room: its last lines are worth just enough, after everything better.
      offer(d, "fact", main.has(file.path) ? Math.max(faded, FLOOR) : faded, why);
    });
  });

  // One hop: people, projects and areas named in the best facts so far.
  const ranked = [...out.values()].filter((c) => c.group === "fact").sort((a, b) => b.value - a.value || byId(a.doc, b.doc));
  const top = new Set(fits.slice(0, 2).map((f) => f.file.path));
  const hops = new Map<FileInfo, { score: number; name: string }>();
  for (const c of ranked.slice(0, HOP_FROM)) {
    if (c.value < FLOOR) break;
    for (const file of index.files.values()) {
      if (file.path === c.doc.path || top.has(file.path) || isStanding(file.path)) continue;
      const n = file.names.find((x) => properNameIn(c.doc.text, x));
      if (!n) continue;
      const have = hops.get(file) ?? { score: 0, name: n.raw };
      have.score += c.value * index.specificity(n, file.path);
      hops.set(file, have);
    }
  }
  const bestHops = [...hops].sort((a, b) => b[1].score - a[1].score || byId(a[0].doc, b[0].doc)).slice(0, HOP_FILES);
  for (const [file, { score, name }] of bestHops) {
    const strength = Math.min(1, score);
    file.lines
      .map((d, i) => ({ d, v: WEIGHTS.hop * strength + WEIGHTS.hopMatch * (match.get(d) ?? 0) + (i === 0 ? 0.08 : 0) + (isRule(d.text) ? WEIGHTS.ruleInFile : 0) + (d.key ? WEIGHTS.tracked : 0) + quality(d) }))
      .sort((a, b) => b.v - a.v || a.d.line - b.d.line)
      .slice(0, HOP_LINES)
      .forEach(({ d, v }) => offer(d, "fact", v, `about ${name}, named in a fact above`));
  }

  const logs = logsFor(req, index, fits, first.alone, project);
  const latest = logs.named?.log()!.map((l) => l.doc) ?? [];
  for (const d of logs.newest) offer(d, "fact", NEWEST, "newest line of a log that fits the task");
  // Every current line of these is shown or named, so none may be too weak to mention.
  for (const d of latest) offer(d, "fact", FLOOR, "in the log of this work");

  return {
    candidates: [...out.values()].sort((a, b) => b.value - a.value || byId(a.doc, b.doc)),
    files: fits,
    applies,
    newest: logs.newest,
    latest,
    toRead,
    matched: fits.length > 0 || match.size > 0 || toRead.length > 0,
    notes,
  };
}
