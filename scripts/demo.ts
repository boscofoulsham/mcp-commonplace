// A short, real walk-through of v2 on the fictional Snoozly corpus (bench/corpus), with no account,
// no key and no network after the first model download. Usage: node scripts/demo.ts [--lexical]
// Prints what an agent would see: hybrid search, a temporal (as_of) search, a supersede and the
// consolidation summary. The clock is fixed so the output is the same on every machine.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshotFromDir } from "../src/cli/brief.ts";
import { consolidate } from "../src/core/consolidate/index.ts";
import { duplicateGroupCount } from "../src/core/consolidate/report.ts";
import { buildCorpus } from "../src/core/retrieval/index.ts";
import { TOOLS } from "../src/core/tools.ts";
import type { RetrievalDeps, ToolContext } from "../src/core/types.ts";
import { FileEmbeddingCache, InMemoryVectorIndex, LocalEmbedder } from "../src/store/index/local.ts";
import { syncIndex } from "../src/store/index/sync.ts";
import { InMemoryStore } from "../src/store/memory.ts";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const NOW = new Date("2026-12-01T12:00:00Z");
const lexical = process.argv.includes("--lexical");

const snapshot = await snapshotFromDir(join(ROOT, "bench", "corpus"));
const store = new InMemoryStore();
await store.seed(Object.fromEntries(snapshot.files.map((f) => [f.path, f.content])));

let retrieval: RetrievalDeps | undefined;
if (!lexical) {
  try {
    await import("@huggingface/transformers");
  } catch {
    process.stderr.write("The local embedding model needs the optional dependency @huggingface/transformers: run npm ci without --omit=optional, or use node scripts/demo.ts --lexical.\n");
    process.exit(1);
  }
  const cacheDir = join(ROOT, ".cache");
  const embedder = new LocalEmbedder({ modelDir: join(cacheDir, "models") });
  const index = new InMemoryVectorIndex();
  const cache = await FileEmbeddingCache.open(cacheDir);
  await syncIndex(buildCorpus(await store.snapshot(), NOW), embedder, index, { cache });
  await cache.flush();
  retrieval = { embedder, index, timeoutMs: 0 };
}

const ctx: ToolContext = { store, actor: { client: "demo", user: "demo" }, now: () => NOW, ...(retrieval ? { retrieval } : {}) };
const tool = (name: string) => {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) throw new Error(`no tool ${name}`);
  return def;
};
const show = (label: string, text: string, lines = 4): void => {
  // File versions (40-character blob SHAs) are left out to keep lines readable; the tools return them.
  const body = text
    .split("\n")
    .filter((l) => !l.startsWith("[memory]"))
    .slice(0, lines)
    .map((l) => l.replace(/ \(version [0-9a-f]{40}\)/g, ""));
  process.stdout.write(`> ${label}\n${body.join("\n")}\n\n`);
};

const search = (query: string, extra: Record<string, unknown> = {}) => tool("memory_search").handler(ctx, { query, limit: 3, ...extra });

show('memory_search "when is the app v2 launch?"', (await search("when is the app v2 launch?")).text);
show('memory_search "when is the app v2 launch?" as_of 2026-07-01', (await search("when is the app v2 launch?", { as_of: "2026-07-01" })).text);

const read = await tool("memory_search").handler(ctx, { query: "Sleep Coach monthly price", limit: 1 });
const top = (read.data?.results as { path: string; line_id: string }[] | undefined)?.[0];
if (top) {
  const sup = await tool("memory_supersede").handler(ctx, {
    path: top.path,
    line_id: top.line_id,
    new_line: "[stated] Sleep Coach costs 6.99 pounds a month from January 2027.",
  });
  show(`memory_supersede ${top.path} ${top.line_id}`, sup.text, 2);
}

const report = await consolidate(await store.snapshot(), { now: NOW, ...(retrieval?.embedder ? { embedder: retrieval.embedder } : {}) });
show(
  "consolidate (dry run)",
  `${duplicateGroupCount(report)} facts written more than once, ${report.conflicts.length} same-key conflicts, ${report.supersedeCandidates.length} possible updates, ${report.stale.length} facts and files past review`,
  1,
);
