// Scores memory_search of one source tree on the held-out queries (bench/v3/README.md).
//   node bench/v3/score-queries.ts <tree> [--mode keywords|hybrid|both] [--split dev|test|both] [--out <path without extension>]
// Every report also gives the figures with the project files left where the set put them (README.md, "Known flaws").
// Prints and writes totals only, never a query or a result, so a report can be shared with people who tune.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import type { ToolOutput } from "../../src/core/types.ts";
import { AS_OF, estimateTokens, loadTree, loadWorld, memoryLines, readWorld, share, V3_ROOT, type MemoryFile, type Mode, type Session } from "./harness.ts";

export interface Query {
  id: string;
  split: "dev" | "test";
  type: string;
  query: string;
  gold: string[];
  gold_mode: "any" | "all";
  stale: string[];
}

/** One search result as an agent sees it: the hit's own line, and what its entry says of other lines. */
export interface Hit {
  /** "path:line" of the ranked line. */
  at: string;
  /** "path:line" of each line whose words can be read in the entry, in the order shown, the hit itself first. */
  shown: string[];
  /** "path:line" of every line the entry names, with its words or only by place. */
  named: string[];
}

export interface QueryScore {
  type: string;
  split: "dev" | "test";
  recall5: number;
  rr: number;
  /** Any gold line shown in the top 5 entries, as a hit or inside a note. */
  shown5: boolean;
  tokens: number;
  /** Only for unmarked-stale. */
  stale?: { inTop5: boolean; unmarkedInTop5: boolean; currentFirst: boolean };
}

const TOP = 5;

/** Reads the ranked hits from the structured result, and what each entry shows from the text. `words`: "path:line" to text. */
export function readHits(out: ToolOutput, words: Map<string, string>): Hit[] {
  const results = (out.data?.results ?? []) as Array<{ path: string; line: number }>;
  const entries: string[] = [];
  for (const line of out.text.split("\n")) {
    // The next numbered entry starts a block; any other line belongs to the block above it.
    if (line.startsWith(`${entries.length + 1}. `)) entries.push(line);
    else if (entries.length > 0) entries[entries.length - 1] += `\n${line}`;
  }
  if (entries.length !== results.length) throw new Error(`the text shows ${entries.length} results and the data has ${results.length}`);
  return results.map((r, i) => {
    const at = `${r.path}:${r.line}`;
    const entry = entries[i] ?? "";
    const places = [...entry.matchAll(/(?<![\w./-])((?:[a-z0-9-]+\/)*[a-z0-9-]+\.md):(\d+)/g)].map((m) => `${m[1]}:${m[2]}`);
    if (!places.includes(at)) throw new Error(`the text of result ${i + 1} does not name ${at}`);
    const named = [...new Set([at, ...places])];
    const readable = (place: string): boolean => entry.includes(words.get(place) ?? "\0");
    return { at, shown: named.filter((n) => n === at || readable(n)), named };
  });
}

/** Gold and stale are "path:line". */
export function scoreQuery(q: Query, gold: string[], stale: string[], hits: Hit[], tokens: number): QueryScore {
  const top = hits.slice(0, TOP);
  const found = gold.filter((g) => top.some((h) => h.at === g)).length;
  const first = hits.findIndex((h) => gold.includes(h.at));
  const score: QueryScore = {
    type: q.type,
    split: q.split,
    recall5: q.gold_mode === "all" ? found / gold.length : found > 0 ? 1 : 0,
    rr: first === -1 ? 0 : 1 / (first + 1),
    shown5: gold.some((g) => top.some((h) => h.shown.includes(g))),
    tokens,
  };
  if (q.type !== "unmarked-stale") return score;
  const withStale = top.filter((h) => h.shown.some((s) => stale.includes(s)));
  const flat = hits.flatMap((h) => h.shown);
  const firstGold = flat.findIndex((s) => gold.includes(s));
  const firstStale = flat.findIndex((s) => stale.includes(s));
  score.stale = {
    inTop5: withStale.length > 0,
    // The entry that shows the old line must itself name a newer one; a separate hit elsewhere is not a note.
    unmarkedInTop5: withStale.some((h) => !h.named.some((s) => gold.includes(s))),
    currentFirst: firstGold !== -1 && (firstStale === -1 || firstGold < firstStale),
  };
  return score;
}

export interface Summary {
  queries: number;
  recall_at_5: number;
  mrr: number;
  shown_at_5: number;
  by_type: Record<string, { queries: number; recall_at_5: number; mrr: number; shown_at_5: number }>;
  unmarked_stale: { queries: number; stale_in_top_5: number; stale_in_top_5_without_note: number; current_value_first: number };
  tokens_per_query: { mean: number; median: number; max: number };
}

const round = (n: number): number => Math.round(n * 1000) / 1000;
const mean = (ns: number[]): number => (ns.length === 0 ? 0 : ns.reduce((a, b) => a + b, 0) / ns.length);

export function summarise(scores: QueryScore[]): Summary {
  const rates = (s: QueryScore[]) => ({
    queries: s.length,
    recall_at_5: round(mean(s.map((x) => x.recall5))),
    mrr: round(mean(s.map((x) => x.rr))),
    shown_at_5: round(mean(s.map((x) => (x.shown5 ? 1 : 0)))),
  });
  const stale = scores.flatMap((s) => (s.stale ? [s.stale] : []));
  const tokens = scores.map((s) => s.tokens).sort((a, b) => a - b);
  const mid = Math.floor(tokens.length / 2);
  return {
    ...rates(scores),
    by_type: Object.fromEntries([...new Set(scores.map((s) => s.type))].map((type) => [type, rates(scores.filter((s) => s.type === type))])),
    unmarked_stale: {
      queries: stale.length,
      stale_in_top_5: stale.filter((s) => s.inTop5).length,
      stale_in_top_5_without_note: stale.filter((s) => s.unmarkedInTop5).length,
      current_value_first: stale.filter((s) => s.currentFirst).length,
    },
    tokens_per_query: {
      mean: Math.round(mean(tokens)),
      median: tokens.length % 2 === 1 ? (tokens[mid] ?? 0) : Math.round(mean(tokens.slice(Math.max(0, mid - 1), mid + 1))),
      max: tokens.at(-1) ?? 0,
    },
  };
}

/** Runs and scores every query. Never sends `also`: an agent's rephrasings would be part of the result. */
export async function scoreAll(session: Session, queries: Query[], world: MemoryFile[], mode: Mode): Promise<QueryScore[]> {
  const place = new Map(memoryLines(world).map((l) => [l.text, `${l.path}:${l.line}`]));
  const words = new Map([...place].map(([text, at]) => [at, text]));
  const locate = (text: string, id: string): string => {
    const at = place.get(text);
    if (!at) throw new Error(`${id}: not in the world: ${text}`);
    return at;
  };
  const scores: QueryScore[] = [];
  for (const q of queries) {
    const input: Record<string, unknown> = { query: q.query, as_of: AS_OF, mode: mode === "hybrid" ? "hybrid" : "lexical" };
    // The README: questions about the past need closed lines too. By type, so no gold decides it.
    if (q.type === "temporal") input.include_history = true;
    const out = await session.call("memory_search", input);
    if (out.data?.degraded) throw new Error(`${mode} search degraded: ${String(out.data.degraded)}`);
    if (out.data?.mode !== input.mode) throw new Error(`asked for ${String(input.mode)}, got ${String(out.data?.mode)}`);
    scores.push(scoreQuery(q, q.gold.map((g) => locate(g, q.id)), q.stale.map((s) => locate(s, q.id)), readHits(out, words), estimateTokens(out.text)));
  }
  return scores;
}

export function loadQueries(file: string = join(V3_ROOT, "queries.jsonl")): Query[] {
  return readFileSync(file, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as Query);
}

type BySplit<T> = Partial<Record<Mode, Partial<Record<"dev" | "test", T>>>>;
export interface Report {
  commit: string | null;
  as_of: string;
  embedder: string;
  modes: BySplit<Summary>;
  /** The same run with every file at the path the set gave it, where the server cannot read all of them. */
  as_written: { lines: number; readable_lines: number; modes: BySplit<Pick<Summary, "queries" | "recall_at_5" | "mrr">> };
}

export function toMarkdown(r: Report): string {
  const out = [
    `# Held-out queries: commit ${r.commit ?? "unknown"}`,
    "",
    `\`memory_search\` through its real handler, default limit (20 results), as of ${r.as_of}. Hybrid uses ${r.embedder}. Totals only.`,
    "",
    "Recall@5: for `multihop` the share of its facts found, otherwise 1 when any gold line is a top 5 hit. MRR: over the results returned. Shown@5: a gold line can be read in the top 5 entries, as a hit or inside a note. `temporal` queries run with `include_history`. Tokens are characters / 4.",
  ];
  for (const [mode, splits] of Object.entries(r.modes)) {
    for (const [split, s] of Object.entries(splits)) {
      const u = s.unmarked_stale;
      out.push("", `## ${mode}, ${split}`, "", "| Type | Queries | Recall@5 | MRR | Shown@5 |", "| --- | --- | --- | --- | --- |");
      const row = (name: string, x: { queries: number; recall_at_5: number; mrr: number; shown_at_5: number }): string =>
        `| ${name} | ${x.queries} | ${x.recall_at_5.toFixed(3)} | ${x.mrr.toFixed(3)} | ${x.shown_at_5.toFixed(3)} |`;
      out.push(row("**all**", s), ...Object.entries(s.by_type).map(([type, x]) => row(type, x)));
      out.push(
        "",
        `- Old value in the top 5: ${share(u.stale_in_top_5, u.queries)}`,
        `- Old value in the top 5 with no note naming the newer line: ${share(u.stale_in_top_5_without_note, u.queries)}`,
        `- Current value first: ${share(u.current_value_first, u.queries)}`,
        `- Tokens per query: mean ${s.tokens_per_query.mean}, median ${s.tokens_per_query.median}, most ${s.tokens_per_query.max}`,
      );
    }
  }
  const w = r.as_written;
  out.push(
    "",
    "## With the files where the set put them",
    "",
    `Some project files of the set are at paths the server does not accept, so above they are loaded under \`topics/\` (bench/v3/README.md, "Known flaws"). Left in place, the server can read ${w.readable_lines} of ${w.lines} lines:`,
    "",
    "| Mode | Split | Queries | Recall@5 | MRR |",
    "| --- | --- | --- | --- | --- |",
    ...Object.entries(w.modes).flatMap(([mode, splits]) =>
      Object.entries(splits).map(([split, x]) => `| ${mode} | ${split} | ${x.queries} | ${x.recall_at_5.toFixed(3)} | ${x.mrr.toFixed(3)} |`),
    ),
  );
  return `${out.join("\n")}\n`;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { mode: { type: "string", default: "both" }, split: { type: "string", default: "both" }, out: { type: "string" } },
  });
  const [path] = positionals;
  if (!path || positionals.length > 1 || !["keywords", "hybrid", "both"].includes(values.mode) || !["dev", "test", "both"].includes(values.split)) {
    throw new Error("usage: node bench/v3/score-queries.ts <tree> [--mode keywords|hybrid|both] [--split dev|test|both] [--out <path without extension>]");
  }
  const tree = await loadTree(path);
  const world = loadWorld();
  const asWritten = readWorld();
  const unreadable = new Set(tree.unreadable(asWritten));
  const lines = memoryLines(asWritten);
  const splits = values.split === "both" ? (["dev", "test"] as const) : [values.split as "dev" | "test"];
  const queries = loadQueries().filter((q) => splits.includes(q.split));
  const report: Report = {
    commit: tree.commit,
    as_of: AS_OF,
    embedder: "the local embedder that bench/ uses",
    modes: {},
    as_written: { lines: lines.length, readable_lines: lines.filter((l) => !unreadable.has(l.path)).length, modes: {} },
  };
  for (const mode of values.mode === "both" ? (["keywords", "hybrid"] as const) : [values.mode as Mode]) {
    const bySplit = (scores: QueryScore[]) => splits.map((split) => [split, summarise(scores.filter((s) => s.split === split))] as const);
    report.modes[mode] = Object.fromEntries(bySplit(await scoreAll(await tree.open(world, AS_OF, mode), queries, world, mode)));
    const left = bySplit(await scoreAll(await tree.open(asWritten, AS_OF, mode, true), queries, asWritten, mode));
    report.as_written.modes[mode] = Object.fromEntries(left.map(([split, { queries: n, recall_at_5, mrr }]) => [split, { queries: n, recall_at_5, mrr }]));
  }
  console.log(toMarkdown(report));
  if (values.out) {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(`${values.out}.json`, `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(`${values.out}.md`, toMarkdown(report));
  }
}

if (process.argv[1] === import.meta.filename) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(2);
  });
}
