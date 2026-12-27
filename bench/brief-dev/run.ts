// node bench/brief-dev/run.ts [--fresh] [--hybrid] [--max-tokens N] [--show <task id>] [--json] [--problems]
// Compares memory_brief with the way of starting a task that v2 asked for (memory_search on the task, then
// profile.md, preferences.md and topics/agent-lessons.md read in full; the search is today's, not v2's) on the eight dev tasks.
// --problems runs the cases of problems.ts instead: does each brief show what it must, on invented memories.
// --fresh runs six tasks written after the weights were set, and not used to set them.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { snapshotFromDir } from "../../src/cli/brief.ts";
import { TOOLS } from "../../src/core/tools.ts";
import { buildCorpus } from "../../src/core/retrieval/index.ts";
import type { MemoryStore, ToolContext } from "../../src/core/types.ts";
import { BENCH_NOW, BENCH_ROOT, embedCorpus } from "../env.ts";
import { PROBLEMS, runProblems } from "./problems.ts";
import { loadDevTasks, scoreText, totals, type DevTask, type TaskScore } from "./score.ts";

const { values: args } = parseArgs({
  options: {
    hybrid: { type: "boolean", default: false },
    "max-tokens": { type: "string" },
    show: { type: "string" },
    fresh: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    problems: { type: "boolean", default: false },
  },
});

if (args.problems) {
  const outcomes = await runProblems();
  const shown = outcomes.find((o) => o.id === args.show);
  if (shown) console.log(shown.answer.text);
  else {
    for (const [n, title] of Object.entries(PROBLEMS)) {
      const mine = outcomes.filter((o) => o.problem === Number(n));
      const checks = mine.reduce((k, o) => k + o.passed + o.failed.length, 0);
      console.log(`${n}. ${title}: ${mine.filter((o) => o.failed.length === 0).length} of ${mine.length} cases, ${mine.reduce((k, o) => k + o.passed, 0)} of ${checks} checks`);
      for (const o of mine) for (const f of o.failed) console.log(`    ${o.id}: ${f}`);
    }
    const sizes = outcomes.filter((o) => o.answer.max === 2000).map((o) => ({ text: o.answer.text.length / 4, json: o.answer.json.length / 4, tokens: o.answer.tokens }));
    const mean = (f: (s: (typeof sizes)[number]) => number): number => Math.round(sizes.reduce((k, s) => k + f(s), 0) / sizes.length);
    console.log(`mean tokens at the default budget: reported ${mean((s) => s.tokens)}, text only ${mean((s) => s.text)}, structured only ${mean((s) => s.json)}, both ${mean((s) => s.text + s.json)}`);
  }
  process.exit(0);
}

const snapshot = await snapshotFromDir(join(BENCH_ROOT, "corpus"));
const docs = buildCorpus(snapshot, BENCH_NOW);
const tasks = await loadDevTasks(join(BENCH_ROOT, "brief-dev", args.fresh ? "fresh.json" : "tasks.json"), docs);

const readOnly = (): never => {
  throw new Error("the dev tasks never write");
};
const store: MemoryStore = {
  snapshot: async () => snapshot,
  get: async (path) => snapshot.files.find((f) => f.path === path) ?? null,
  put: readOnly,
  delete: readOnly,
};
const retrieval = args.hybrid ? (await embedCorpus(docs)).deps : undefined;
// The documents may come from the embedding cache; a query needs the model itself. Fail here rather than
// report keyword-only numbers as hybrid.
await retrieval?.embedder?.embed(["check"], "query");
const ctx: ToolContext = {
  store,
  actor: { client: "bench", user: "bench" },
  now: () => BENCH_NOW,
  ...(retrieval ? { retrieval } : {}),
};

async function call(name: string, input: Record<string, unknown>): Promise<string> {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) throw new Error(`no tool ${name}`);
  return (await def.handler(ctx, input)).text;
}

/** What an agent following the v2 server instructions has read before it starts. */
async function searchAndRead(task: DevTask): Promise<string> {
  const parts = [await call("memory_search", { query: task.task })];
  for (const path of ["profile.md", "preferences.md", "topics/agent-lessons.md"]) parts.push(await call("memory_read", { path }));
  return parts.join("\n");
}

const maxTokens = args["max-tokens"] ? { max_tokens: Number(args["max-tokens"]) } : {};
const systems: Record<string, (t: DevTask) => Promise<string>> = {
  "search + 3 files": searchAndRead,
  "memory_brief, task only": (t) => call("memory_brief", { task: t.task, ...maxTokens }),
  "memory_brief, with also": (t) => call("memory_brief", { task: t.task, ...(t.also ? { also: t.also } : {}), ...maxTokens }),
};

if (args.show) {
  const t = tasks.find((x) => x.id === args.show);
  if (!t) throw new Error(`no dev task ${args.show}`);
  console.log(await systems["memory_brief, task only"]!(t));
  process.exit(0);
}

const report: Record<string, TaskScore[]> = {};
for (const [name, run] of Object.entries(systems)) {
  report[name] = [];
  for (const t of tasks) report[name].push(scoreText(t, await run(t)));
}

if (args.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`mode: ${args.hybrid ? "hybrid" : "lexical"}\n`);
  for (const [name, scores] of Object.entries(report)) {
    const t = totals(scores);
    console.log(`${name}: needed facts ${(t.recall * 100).toFixed(1)}%, stale shown without a mark ${t.staleShown}, with one ${t.staleMarked}, mean tokens ${Math.round(t.meanTokens)}`);
    for (const s of scores) {
      console.log(`  ${s.id}: ${s.found}/${s.needed}, stale ${s.staleShown.length}/${s.stale}, ${s.tokens} tokens`);
      for (const m of s.missing) console.log(`    missing: ${m}`);
      for (const m of s.staleShown) console.log(`    stale:   ${m}`);
    }
  }
}
