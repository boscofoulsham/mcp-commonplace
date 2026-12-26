// Scores every current line for one task. Each signal is deterministic and weak on its own:
// searches (whole task, its parts, the caller's other phrasings, associated words), files the task
// names, all lines of the best files, and one hop to people and projects named in the facts found.
import { searchMemory } from "../retrieval/index.ts";
import { tokenise } from "../search.ts";
import type { RetrievalDeps, RetrievalDoc, Snapshot } from "../types.ts";
import { projectOf, type FileInfo, type LineIndex } from "./lines.ts";
import { haystack, isAgentRule, isRule, namedIn, properNameIn, taskQueries, UNSPACED, type NameHaystack, type TaskQuery } from "./words.ts";
import type { BriefRequest } from "./types.ts";

export type Group = "rule" | "preference" | "user" | "lesson" | "fact";

export interface Candidate {
  doc: RetrievalDoc;
  group: Group;
  value: number;
  why: string;
  /** Close to the task itself, not only to something the task led to. */
  direct: boolean;
}

export interface Gathered {
  /** Every line worth considering, best first. */
  candidates: Candidate[];
  /** Files by how well they fit the task, best first; standing files are not in it. */
  files: { file: FileInfo; fit: number }[];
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

/** Whether guidance is for this task: outside any project, or in the project of one of the two best files. */
export function applies(path: string, files: { file: FileInfo }[]): boolean {
  const p = projectOf(path);
  return p === null || files.slice(0, 2).some((f) => projectOf(f.file.path) === p);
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
}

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
  queries: TaskQuery[],
  deps: RetrievalDeps | undefined,
  now: Date,
  before: Matches = { match: new Map(), top: 0, notes: [] },
): Promise<Matches> {
  // No reranker: it scores one query against 20 lines, while a brief merges many queries and needs whole files.
  const semantic = deps?.embedder && deps.index ? { embedder: deps.embedder, index: deps.index } : undefined;
  const outcomes = await Promise.all(
    queries.map(async (q) => ({
      q,
      out: await searchMemory(snapshot, { text: q.text, limit: SEARCH_DEPTH, now }, q.semantic ? semantic : undefined),
    })),
  );
  const notes = outcomes.some(({ out }) => out.degraded) ? ["Search by meaning failed, so this brief used keywords only."] : [];
  // Raw BM25 scores share one scale across queries, so a part that matches rare words outranks one that
  // matches common ones. Rank fusion would hide that.
  const top = Math.max(before.top, ...outcomes.flatMap(({ out }) => out.results.map((r) => r.channels.lexical?.score ?? 0)));
  const { match } = before;
  const raise = (doc: RetrievalDoc, v: number): void => {
    const have = match.get(doc) ?? 0;
    // The best query decides; agreement between queries adds a little.
    match.set(doc, Math.min(1, Math.max(have, v) + 0.1 * Math.min(have, v)));
  };
  for (const { q, out } of outcomes) {
    const cosines = out.results.map((r) => r.channels.dense?.score).filter((s) => s !== undefined);
    const own = Math.max(...out.results.map((r) => r.channels.lexical?.score ?? 0));
    const best = Math.max(...cosines);
    const usual = [...cosines].sort((a, b) => a - b)[Math.floor(cosines.length / 2)] ?? 0;
    for (const r of out.results) {
      const raw = r.channels.lexical?.score ?? 0;
      const lexical = raw > 0 ? (0.6 * raw) / top + (0.4 * raw) / own : 0;
      const dense = r.channels.dense && best > usual ? Math.max(0, (r.channels.dense.score - usual) / (best - usual)) : 0;
      const v = Math.max(lexical, 0.75 * dense, 0.6 * lexical + 0.5 * dense);
      if (v > 0) raise(r.doc, q.weight * Math.min(1, v));
    }
  }
  return { match, top, notes: [...before.notes, ...notes] };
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

/** Before key: and until: existed, replaced facts were moved under a History heading. */
export function isPastSection(section: string | undefined): boolean {
  return /^(?:history|archive|old)$/i.test(section?.trim() ?? "");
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

export async function gather(
  snapshot: Snapshot,
  index: LineIndex,
  req: BriefRequest,
  deps: RetrievalDeps | undefined,
  now: Date,
): Promise<Gathered> {
  const hints = [req.project, req.repo?.split("/").pop()].filter((s) => s !== undefined).map((s) => s.replace(/[-_]+/g, " "));
  const queries = taskQueries(req.task, req.also, hints, index.idf);
  const first = await runQueries(snapshot, queries, deps, now);
  addMentions(haystack(req.task), index, first.match);
  const asked = new Map(first.match);
  const more = feedbackQueries(index, first.match, new Set(queries.flatMap((q) => tokenise(q.text))));
  const { match, notes } = more.length > 0 ? await runQueries(snapshot, more, deps, now, first) : first;
  addUnspacedMatches(req.task, index, match);

  // Which files is this about?
  const inTask = haystack(req.task);
  const inAlso = haystack([...req.also, ...hints].join(" \n "));
  let project: string | null = null;
  if (req.project) {
    const want = haystack(req.project.replace(/[-_]+/g, " "));
    const hit = [...index.files.values()].find((f) => projectOf(f.path) && f.names.some((n) => namedIn(want, n)));
    const slug = `projects/${req.project.toLowerCase()}/`;
    project = [...index.files.keys()].some((p) => p.startsWith(slug)) ? slug : hit ? projectOf(hit.path) : null;
    if (!project) notes.push(`No project called "${req.project.slice(0, 80)}" in memory.`);
  }
  // How strongly the task names each file.
  const nameHit = new Map<FileInfo, number>();
  const projects = new Map<string, number>();
  for (const file of index.files.values()) {
    let named = 0;
    for (const n of file.names) {
      const weight = index.specificity(n, file.path) * (n.common ? WEIGHTS.commonName : 1);
      if (namedIn(inTask, n)) named = Math.max(named, weight);
      else if (namedIn(inAlso, n)) named = Math.max(named, 0.8 * weight);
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
    const best = file.lines.map((d) => match.get(d) ?? 0).sort((a, b) => b - a);
    const lines = ((best[0] ?? 0) + 0.5 * (best[1] ?? 0) + 0.25 * (best[2] ?? 0)) / 1.75;
    const fit = WEIGHTS.fileName * named + WEIGHTS.fileLines * lines + WEIGHTS.fileDescription * (match.get(file.doc) ?? 0);
    if (fit > 0) fits.push({ file, fit });
  }
  fits.sort((a, b) => b.fit - a.fit || byId(a.file.doc, b.file.doc));
  const bestFit = fits[0]?.fit ?? 0;
  // A weak best file is not made strong by being best: below this, fits are not scaled up.
  const scale = Math.max(bestFit, 0.9);

  const out = new Map<RetrievalDoc, Candidate>();
  const main = new Set(fits.slice(0, 2).filter((f) => f.fit >= WEIGHTS.mainFit * scale).map((f) => f.file.path));
  const offer = (doc: RetrievalDoc, group: Group, value: number, why: string): void => {
    const have = out.get(doc);
    const direct = main.has(doc.path) || (asked.get(doc) ?? 0) >= 0.35;
    if (!have || value > have.value) out.set(doc, { doc, group: have?.group ?? group, value, why: have && have.group !== group ? have.why : why, direct });
  };

  // Always-on material first, so a preference stays a preference however it is found later.
  for (const file of index.files.values()) {
    const { path } = file;
    if (isPreferences(path) && applies(path, fits)) {
      for (const d of file.lines) {
        const m = match.get(d) ?? 0;
        if (isRule(d.text)) offer(d, "rule", 0.8 + 0.2 * m + quality(d), "standing rule");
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
        const least = setByUser(d) && applies(path, fits) ? FLOOR : 0;
        offer(d, "lesson", Math.max(least, (isRule(d.text) ? 0.34 : 0.2) + 0.6 * (match.get(d) ?? 0) + quality(d) + redundant), "lesson from earlier agent work");
      }
    } else {
      for (const d of file.lines) {
        if (setByUser(d) && isAgentRule(d.text)) offer(d, "rule", 0.7 + 0.2 * (match.get(d) ?? 0) + quality(d), "standing rule for agents");
      }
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

  return {
    candidates: [...out.values()].sort((a, b) => b.value - a.value || byId(a.doc, b.doc)),
    files: fits,
    matched: fits.length > 0 || match.size > 0,
    notes,
  };
}
