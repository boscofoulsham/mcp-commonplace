/**
 * Checks the held-out v3 evaluation set: that every gold, stale and source text is really in the
 * world exactly once, that the split sizes and type counts are as documented, and that the
 * superseded links resolve. Run: node bench/v3/check-data.ts
 *
 * It parses the files itself, on purpose: the set must not depend on the code it measures.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

interface Line {
  path: string;
  text: string;
  at: string;
  meta: string;
}
interface CheckItem {
  id: string;
  must: string;
  kind: string;
  sources: string[];
}
interface Task {
  id: string;
  split: string;
  task: string;
  hand_brief: string;
  checklist: CheckItem[];
  stale_traps: string[];
}
interface Query {
  id: string;
  split: string;
  type: string;
  query: string;
  gold: string[];
  gold_mode: string;
  stale: string[];
}

const HERE = import.meta.dirname;
const WORLD = join(HERE, "world");
const LAST_DAY = "2026-12-20";
const EM_DASH = String.fromCharCode(0x2014);
const KINDS = ["fact", "preference", "lesson", "current-value", "avoid"];
const TYPES = ["paraphrase", "keyword", "alias", "temporal", "multihop", "unmarked-stale"];
/** Function words and question words, which do not count as shared content. */
const STOP = new Set(
  (
    "a about after all am an and any anyone anybody are as at be because been before by can could did do does down " +
    "else ever every for from get go had has have her him his how i if in into is it its just me my myself never no " +
    "not of off on one only or our out over she should so some somebody someone something than that the their them " +
    "then there they this to too up us was we what when where which who why will with without would you your"
  ).split(" ")
);

const errors: string[] = [];
const check = (ok: boolean, message: string): void => {
  if (!ok) errors.push(message);
};

/** Rough stem, so "copies" and "copy", or "weighs" and "weighing", count as the same word. */
const stem = (word: string): string =>
  word.replace(/(ings?|ies|ed|es|s|y|e)$/, (end) => (word.length - end.length >= 3 ? "" : end));

const contentWords = (text: string): Set<string> =>
  new Set(
    (text.toLowerCase().replace(/'s\b/g, "").match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP.has(w)).map(stem)
  );

const raw = new Map<string, string>();
const lines: Line[] = [];
for (const entry of readdirSync(WORLD, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const full = join(entry.parentPath, entry.name);
  const path = relative(WORLD, full).split(sep).join("/");
  const content = readFileSync(full, "utf8");
  raw.set(path, content);
  const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(content) ?? [];
  check(front !== undefined && /^name: /m.test(front) && /^description: /m.test(front), `${path}: bad frontmatter`);
  for (const line of (body ?? "").split("\n").filter((l) => l !== "")) {
    const m = /^- \[(?:stated|inferred|observed)\] (.+) <!-- (by:\S+ at:(\d{4}-\d{2}-\d{2}).*) -->$/.exec(line);
    if (!m) {
      errors.push(`${path}: not a fact line: ${line}`);
      continue;
    }
    lines.push({ path, text: m[1]!, meta: m[2]!, at: m[3]! });
    check(m[3]! >= "2026-01-01" && m[3]! <= LAST_DAY, `${path}: date out of range: ${m[3]}`);
  }
}

const byText = new Map<string, Line[]>();
for (const line of lines) byText.set(line.text, [...(byText.get(line.text) ?? []), line]);

/** The one line with exactly this text, which must also not be hidden inside a longer line. */
function unique(text: string, where: string): Line | undefined {
  const found = byText.get(text) ?? [];
  const seen = [...raw.values()].reduce((n, content) => n + content.split(text).length - 1, 0);
  check(found.length === 1 && seen === 1, `${where}: ${found.length} lines, ${seen} mentions: ${text}`);
  return found[0];
}

// Superseded links point at a line in the same file that points back.
let superseded = 0;
for (const line of lines.filter((l) => l.meta.includes("superseded_by:"))) {
  superseded++;
  const until = /until:(\S+)/.exec(line.meta)?.[1];
  const newer = lines.filter((l) => l.path === line.path && l.meta.includes(" supersedes:") && l.at === until);
  check(newer.length === 1, `${line.path}: superseded line without one replacement: ${line.text}`);
}

// Tasks.
const tasks = JSON.parse(readFileSync(join(HERE, "tasks.json"), "utf8")) as Task[];
const count = <T>(items: T[], test: (item: T) => boolean): number => items.filter(test).length;
check(tasks.length === 16, `tasks: ${tasks.length}, expected 16`);
check(count(tasks, (t) => t.split === "dev") === 4, "tasks: expected 4 dev");
check(count(tasks, (t) => t.split === "test") === 12, "tasks: expected 12 test");
check(new Set(tasks.map((t) => t.id)).size === tasks.length, "tasks: repeated id");
for (const t of tasks) {
  const words = t.hand_brief.split(/\s+/).length;
  check(words >= 80 && words <= 250, `${t.id}: hand_brief is ${words} words`);
  check(t.checklist.length >= 6 && t.checklist.length <= 10, `${t.id}: ${t.checklist.length} checklist items`);
  check(t.stale_traps.length > 0, `${t.id}: no stale_traps`);
  check(new Set(t.checklist.map((c) => c.id)).size === t.checklist.length, `${t.id}: repeated checklist id`);
  for (const c of t.checklist) {
    check(KINDS.includes(c.kind), `${c.id}: unknown kind ${c.kind}`);
    check(c.must !== "" && c.sources.length > 0, `${c.id}: empty`);
    for (const source of c.sources) {
      const at = source.indexOf(":");
      const line = unique(source.slice(at + 1), c.id);
      check(line?.path === source.slice(0, at), `${c.id}: wrong path in ${source}`);
      check(!line?.meta.includes("superseded_by:"), `${c.id}: superseded source ${source}`);
    }
  }
}

// Queries.
const queries = readFileSync(join(HERE, "queries.jsonl"), "utf8")
  .trimEnd()
  .split("\n")
  .map((l) => JSON.parse(l) as Query);
check(queries.length === 90, `queries: ${queries.length}, expected 90`);
check(count(queries, (q) => q.split === "dev") === 25, "queries: expected 25 dev");
check(count(queries, (q) => q.split === "test") === 65, "queries: expected 65 test");
check(count(queries, (q) => q.type === "paraphrase") >= 40, "queries: expected 40 or more paraphrases");
check(count(queries, (q) => q.type === "unmarked-stale") >= 25, "queries: expected 25 or more unmarked-stale");
check(new Set(queries.map((q) => q.id)).size === queries.length, "queries: repeated id");
const goldSplit = new Map<string, string>();
let crossFile = 0;
let sharing = 0;
for (const q of queries) {
  check(TYPES.includes(q.type), `${q.id}: unknown type ${q.type}`);
  check(q.gold.length > 0, `${q.id}: no gold`);
  check(q.gold_mode === (q.type === "multihop" ? "all" : "any"), `${q.id}: wrong gold_mode`);
  check(q.type !== "multihop" || q.gold.length > 1, `${q.id}: multihop needs two facts`);
  check(q.stale.length > 0 === (q.type === "unmarked-stale"), `${q.id}: stale does not fit the type`);
  const gold = q.gold.map((g) => unique(g, q.id));
  const stale = q.stale.map((s) => unique(s, q.id));
  for (const text of q.gold) {
    check((goldSplit.get(text) ?? q.split) === q.split, `${q.id}: gold used in both splits: ${text}`);
    goldSplit.set(text, q.split);
  }
  for (const s of stale) {
    check(!/until:|superseded_by:/.test(s?.meta ?? ""), `${q.id}: stale line is marked`);
    for (const g of gold) check((s?.at ?? "") < (g?.at ?? ""), `${q.id}: stale line is not older than gold`);
  }
  if (stale[0] && !gold.some((g) => g?.path === stale[0]?.path)) crossFile++;
  if (q.type === "paraphrase") {
    const asked = contentWords(q.query);
    for (const g of q.gold) {
      const shared = [...contentWords(g)].filter((w) => asked.has(w));
      if (shared.length > 0) sharing++;
      check(shared.length <= 1, `${q.id}: paraphrase shares ${shared.join(", ")}`);
      if (process.argv.includes("--overlap") && shared.length > 0) console.log(`${q.id} shares: ${shared.join(", ")}`);
    }
  }
}

for (const name of ["tasks.json", "queries.jsonl", "README.md"]) raw.set(name, readFileSync(join(HERE, name), "utf8"));
for (const [path, content] of raw) check(!content.includes(EM_DASH), `${path}: contains an em dash`);

console.log(`world: ${raw.size - 3} files, ${lines.length} fact lines, ${superseded} marked as superseded`);
console.log(`tasks: ${tasks.length}, checklist items: ${tasks.reduce((n, t) => n + t.checklist.length, 0)}`);
for (const type of TYPES) {
  const dev = count(queries, (q) => q.type === type && q.split === "dev");
  const test = count(queries, (q) => q.type === type && q.split === "test");
  console.log(`queries ${type}: ${dev} dev, ${test} test`);
}
console.log(`unmarked-stale with the new value only in another file: ${crossFile}`);
console.log(`paraphrases sharing one content word with their gold: ${sharing}`);
if (errors.length > 0) {
  console.error(`\n${errors.length} problem(s):\n${errors.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log("all checks passed");
}
