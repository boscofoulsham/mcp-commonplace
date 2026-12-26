// What an agent gets for each held-out test task under four conditions, and blind judging of what it makes of it.
//
//   node bench/v3/agent-kit.ts prompts --tree <v3 tree> --v2-tree <v2 tree> --out <new folder> [--mode hybrid|keywords] [--conditions brief,hand,v2,none]
//       brief  the text of memory_brief for the task, and nothing else
//       hand   the hand-written brief
//       v2     profile.md, preferences.md and topics/agent-lessons.md, then memory_search for the task's key terms
//       none   the task alone
//       Writes prompts/<task>-<letter>.md, an empty answers/ folder and private/key.json. Letters are random for each
//       task. Whoever answers gets one prompt file and saves the answer as answers/<task>-<letter>.md.
//   node bench/v3/agent-kit.ts judge --out <same folder>
//       Writes judge/<task>.md (checklist, stale values and the answers by letter) and judge/verdicts.json to fill in.
//   node bench/v3/agent-kit.ts tally --out <same folder>
//       Maps the verdicts back to the conditions and prints totals. private/ is for this step only: keep it from agents and judges.
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AS_OF, estimateTokens, loadTree, loadWorld, share, V3_ROOT, type Mode } from "./harness.ts";

export interface Task {
  id: string;
  split: "dev" | "test";
  task: string;
  hand_brief: string;
  checklist: Array<{ id: string; must: string; kind: string }>;
  stale_traps: string[];
}

export const CONDITIONS = ["brief", "hand", "v2", "none"] as const;
export type Condition = (typeof CONDITIONS)[number];
const LABEL: Record<Condition, string> = { brief: "memory_brief", hand: "hand-written brief", v2: "v2 way", none: "nothing" };

/** Task id, then letter. */
export type Key = Record<string, Record<string, { condition: Condition; context_tokens: number }>>;

/** For one answer: whether each checklist item is met, and which stale values it uses as true now. */
export interface AnswerVerdict {
  checks: Record<string, boolean | null>;
  stale: number[] | null;
}
export type TaskVerdicts = Record<string, Record<string, AnswerVerdict>>;

const TODAY = "Today is Sunday 20 December 2026.";

/** Function words, and the words of asking rather than of the subject. */
const NOT_KEY = new Set(
  (
    "a about after all am an and any are as at back be been but by can cant could did do does dont else for from get getting go going got had has have he help her him his how i if im in into is it " +
    "its ive just let lets like make me my need next of off on one or our out over please put sent send she should so some someone still that the their them then there they thing things this to " +
    "together up us want was we well were what whats when where which who why will with work would write you your draft plan sort finish prepare"
  ).split(" "),
);

/** The task's own words without the function words: one fixed rule for every task, so nobody picks lucky terms. */
export function keyTerms(task: string): string {
  const words = task.replace(/['\u2019](?:s|ve|re|ll|d|m)\b/g, "").replace(/['\u2019]/g, "").match(/[\p{L}\p{N}][\p{L}\p{N}-]*/gu) ?? [];
  return [...new Set(words.filter((w) => !NOT_KEY.has(w.toLowerCase())))].join(" ");
}

/** The same frame for every condition, so only the background differs. */
export function promptFor(task: string, context: string): string {
  const background = context ? `# Background\n\n${context.trim()}\n\n` : "";
  return (
    `${TODAY} You are working for Orla. This is all you have: use no tools and look nothing up.\n\n${background}# Task from Orla\n\n${task}\n\n` +
    "Reply with what you would send Orla: the finished work, and anything she needs to know with it. " +
    "Do not mention how you were briefed, and do not name files, line numbers or notes as your source.\n"
  );
}

function shuffled<T>(items: readonly T[], random: (max: number) => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

/** Gives the conditions of every task letters in a new random order. */
export function assignLetters(tasks: string[], conditions: readonly Condition[], random: (max: number) => number = (max) => randomInt(max)): Record<string, Record<string, Condition>> {
  return Object.fromEntries(tasks.map((id) => [id, Object.fromEntries(shuffled(conditions, random).map((c, i) => [String.fromCharCode(65 + i), c]))]));
}

export function judgeSheet(task: Task, answers: Record<string, string>): string {
  return [
    `# ${task.id}`,
    "",
    `${TODAY} Orla asked: "${task.task}"`,
    "",
    "Several people answered. For each answer say, for every checklist item, whether it is met, judging only what the answer says. Then list the numbers of the stale values it uses as true now; mentioning one as history, or warning about it, is not a hit.",
    "",
    "## Checklist",
    ...task.checklist.map((c) => `- ${c.id}: ${c.must}`),
    "",
    "## Stale values",
    ...task.stale_traps.map((t, i) => `- ${i}: ${t}`),
    "",
    ...Object.entries(answers).flatMap(([letter, text]) => [`## Answer ${letter}`, "", "<<<", text.trim(), ">>>", ""]),
  ].join("\n");
}

export interface Row {
  condition: Condition;
  answers: number;
  checks_met: number;
  checks: number;
  /** Mean over tasks of the share of items met, so a task with a longer checklist does not weigh more. */
  mean_task_score: number;
  by_kind: Record<string, { met: number; of: number }>;
  stale_values_used: number;
  answers_with_stale_value: number;
  mean_context_tokens: number;
}

/** Maps verdicts back to conditions. Refuses a verdict that is missing or names something not in the task. */
export function tally(tasks: Task[], key: Key, verdicts: TaskVerdicts): Row[] {
  const rows = new Map<Condition, Row & { scores: number[]; tokens: number }>();
  for (const [id, letters] of Object.entries(key)) {
    const task = tasks.find((t) => t.id === id);
    if (!task) throw new Error(`no task ${id}`);
    for (const letter of Object.keys(verdicts[id] ?? {})) if (!letters[letter]) throw new Error(`${id}: there is no answer ${letter}`);
    for (const [letter, { condition, context_tokens }] of Object.entries(letters)) {
      const where = `${id} answer ${letter}`;
      const v = verdicts[id]?.[letter];
      if (!v?.checks || !Array.isArray(v.stale)) throw new Error(`${where}: no verdict yet`);
      for (const c of Object.keys(v.checks)) if (!task.checklist.some((x) => x.id === c)) throw new Error(`${where}: no checklist item ${c}`);
      for (const n of v.stale) if (!Number.isInteger(n) || task.stale_traps[n] === undefined) throw new Error(`${where}: no stale value ${n}`);
      const row = rows.get(condition) ?? {
        condition, answers: 0, checks_met: 0, checks: 0, mean_task_score: 0, by_kind: {}, stale_values_used: 0, answers_with_stale_value: 0, mean_context_tokens: 0, scores: [], tokens: 0,
      };
      rows.set(condition, row);
      let met = 0;
      for (const item of task.checklist) {
        const ok = v.checks[item.id];
        if (typeof ok !== "boolean") throw new Error(`${where}: no verdict on ${item.id}`);
        const kind = (row.by_kind[item.kind] ??= { met: 0, of: 0 });
        kind.of++;
        if (ok) {
          kind.met++;
          met++;
        }
      }
      const stale = new Set(v.stale).size;
      row.answers++;
      row.checks_met += met;
      row.checks += task.checklist.length;
      row.scores.push(met / task.checklist.length);
      row.stale_values_used += stale;
      row.answers_with_stale_value += stale > 0 ? 1 : 0;
      row.tokens += context_tokens;
    }
  }
  return CONDITIONS.flatMap((c) => {
    const row = rows.get(c);
    if (!row) return [];
    const { scores, tokens, ...rest } = row;
    return [{ ...rest, mean_task_score: Math.round((1000 * scores.reduce((a, b) => a + b, 0)) / scores.length) / 1000, mean_context_tokens: Math.round(tokens / row.answers) }];
  });
}

/** Signs in an answer that would tell a judge how its writer was briefed. */
export function givesAway(answer: string): string[] {
  const signs: Array<[string, RegExp]> = [
    ["a memory path", /\b(?:profile|preferences|overview|[a-z-]+\/[a-z-]+)\.md\b/],
    ["a tool name", /\bmemory_[a-z_]+/],
    ["a line id", /\bL[0-9a-f]{8}\b/],
    ["its briefing", /\b(?:hand[- ]?(?:written )?brief|the brief (?:says|I was given)|my (?:memory|notes)|your memory|stored memory|(?:no|without any) background)\b/i],
  ];
  return signs.flatMap(([name, re]) => (re.test(answer) ? [name] : []));
}

function loadTasks(): Task[] {
  return (JSON.parse(readFileSync(join(V3_ROOT, "tasks.json"), "utf8")) as Task[]).filter((t) => t.split === "test");
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
const writeJson = (file: string, value: unknown): void => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

async function prompts(treePath: string | undefined, v2Path: string | undefined, out: string, mode: Mode, conditions: Condition[]): Promise<void> {
  if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`${out} is not empty: use a new folder, or the answers and the key would not belong together`);
  const world = loadWorld();
  const open = async (path: string | undefined, option: string, tool: string) => {
    if (!path) throw new Error(`${option} is needed for this condition; leave it out with --conditions`);
    // Held-out text must not end up where the people building that tree would read it.
    if (!relative(resolve(path), resolve(out)).startsWith("..")) throw new Error(`${out} is inside ${path}: write the kit somewhere else`);
    const tree = await loadTree(path);
    if (!tree.tools.includes(tool)) throw new Error(`${tree.root} has no ${tool}`);
    return tree.open(world, AS_OF, mode);
  };
  const v3 = conditions.includes("brief") ? await open(treePath, "--tree", "memory_brief") : null;
  const v2 = conditions.includes("v2") ? await open(v2Path, "--v2-tree", "memory_search") : null;
  const context = async (condition: Condition, task: Task): Promise<string> => {
    if (condition === "none") return "";
    if (condition === "hand") return task.hand_brief;
    if (condition === "brief") return (await v3!.call("memory_brief", { task: task.task })).text;
    const read = await Promise.all(["profile.md", "preferences.md", "topics/agent-lessons.md"].map((path) => v2!.call("memory_read", { path })));
    const found = await v2!.call("memory_search", { query: keyTerms(task.task), mode: mode === "hybrid" ? "hybrid" : "lexical" });
    if (found.data?.degraded) throw new Error(`search degraded: ${String(found.data.degraded)}`);
    return [...read, found].map((r) => r.text).join("\n\n");
  };

  const tasks = loadTasks();
  const letters = assignLetters(tasks.map((t) => t.id), conditions);
  const key: Key = {};
  for (const dir of ["prompts", "answers", "private"]) mkdirSync(join(out, dir), { recursive: true });
  for (const task of tasks) {
    const entries: Key[string] = (key[task.id] = {});
    for (const [letter, condition] of Object.entries(letters[task.id] ?? {})) {
      const text = await context(condition, task);
      entries[letter] = { condition, context_tokens: estimateTokens(text) };
      writeFileSync(join(out, "prompts", `${task.id}-${letter}.md`), promptFor(task.task, text));
    }
  }
  writeJson(join(out, "private", "key.json"), key);
  console.log(`${tasks.length} tasks, ${conditions.length} conditions, in ${out}. Background tokens (characters / 4):\n`);
  console.log(`| Task | ${conditions.map((c) => LABEL[c]).join(" | ")} |\n| --- |${conditions.map(() => " --- |").join("")}`);
  const cells = (id: string): number[] => conditions.map((c) => Object.values(key[id] ?? {}).find((e) => e.condition === c)?.context_tokens ?? 0);
  for (const { id } of tasks) console.log(`| ${id} | ${cells(id).join(" | ")} |`);
  const means = conditions.map((_, i) => Math.round(tasks.reduce((n, t) => n + (cells(t.id)[i] ?? 0), 0) / tasks.length));
  console.log(`| **mean** | ${means.join(" | ")} |`);
}

function judge(out: string): void {
  const key = readJson<Key>(join(out, "private", "key.json"));
  if (existsSync(join(out, "judge", "verdicts.json"))) throw new Error(`${join(out, "judge", "verdicts.json")} exists: move it away before making a new pack`);
  const verdicts: TaskVerdicts = {};
  const sheets: Array<[string, string]> = [];
  for (const task of loadTasks()) {
    const answers: Record<string, string> = {};
    for (const letter of Object.keys(key[task.id] ?? {}).sort()) {
      const file = join(out, "answers", `${task.id}-${letter}.md`);
      if (!existsSync(file) || readFileSync(file, "utf8").trim() === "") throw new Error(`${file} is missing or empty`);
      const text = readFileSync(file, "utf8");
      const signs = givesAway(text);
      if (signs.length > 0) console.warn(`${task.id}-${letter}: names ${signs.join(" and ")}, which may tell the judge how it was briefed. Check it.`);
      answers[letter] = text;
      (verdicts[task.id] ??= {})[letter] = { checks: Object.fromEntries(task.checklist.map((c) => [c.id, null])), stale: null };
    }
    sheets.push([task.id, judgeSheet(task, answers)]);
  }
  mkdirSync(join(out, "judge"), { recursive: true });
  for (const [id, text] of sheets) writeFileSync(join(out, "judge", `${id}.md`), text);
  writeJson(join(out, "judge", "verdicts.json"), verdicts);
  console.log(`${sheets.length} sheets in ${join(out, "judge")}. Fill in verdicts.json: true or false for every check, and a list of stale numbers ([] for none).`);
}

function report(out: string): void {
  const rows = tally(loadTasks(), readJson<Key>(join(out, "private", "key.json")), readJson<TaskVerdicts>(join(out, "judge", "verdicts.json")));
  writeJson(join(out, "private", "tally.json"), rows);
  console.log("| Condition | Answers | Checklist met | Mean per task | Stale values used | Answers with one | Background tokens |\n| --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rows) {
    console.log(`| ${LABEL[r.condition]} | ${r.answers} | ${share(r.checks_met, r.checks)} | ${Math.round(r.mean_task_score * 100)}% | ${r.stale_values_used} | ${r.answers_with_stale_value} | ${r.mean_context_tokens} |`);
  }
  const kinds = [...new Set(rows.flatMap((r) => Object.keys(r.by_kind)))].sort();
  console.log(`\n| Condition | ${kinds.join(" | ")} |\n| --- |${kinds.map(() => " --- |").join("")}`);
  for (const r of rows) console.log(`| ${LABEL[r.condition]} | ${kinds.map((k) => share(r.by_kind[k]?.met ?? 0, r.by_kind[k]?.of ?? 0)).join(" | ")} |`);
}

async function main(): Promise<void> {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: { tree: { type: "string" }, "v2-tree": { type: "string" }, out: { type: "string" }, mode: { type: "string", default: "hybrid" }, conditions: { type: "string", default: CONDITIONS.join(",") } },
  });
  const conditions = v.conditions.split(",") as Condition[];
  if (!v.out || !["hybrid", "keywords"].includes(v.mode) || !conditions.every((c) => CONDITIONS.includes(c)) || new Set(conditions).size !== conditions.length) {
    throw new Error("usage: node bench/v3/agent-kit.ts prompts|judge|tally --out <folder> [--tree <v3 tree>] [--v2-tree <v2 tree>] [--mode hybrid|keywords] [--conditions brief,hand,v2,none]");
  }
  if (positionals[0] === "prompts") return prompts(v.tree, v["v2-tree"], v.out, v.mode as Mode, conditions);
  if (positionals[0] === "judge") return judge(v.out);
  if (positionals[0] === "tally") return report(v.out);
  throw new Error("the first word is prompts, judge or tally");
}

if (process.argv[1] === import.meta.filename) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(2);
  });
}
