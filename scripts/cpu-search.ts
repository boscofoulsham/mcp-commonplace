// Measures the CPU time of one lexical memory_search on the fictional Snoozly corpus (bench/corpus),
// the path a Worker without hybrid bindings takes, and of one memory_write of a file close to the
// 64 KB limit (privacy scan, parse and serialise included). Usage: node scripts/cpu-search.ts [runs]
// "After a write" seeds a new store whose content differs by one appended line each call, so the
// search corpus (cached per content fingerprint for the life of the isolate) is parsed and built
// again, as happens after any write. "Cached" reuses one store, so the parsed
// index is reused. This is Node on your machine, not the Workers runtime: treat it as a guide to
// the order of magnitude, not as the CPU time Cloudflare bills.
import { arch, cpus } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshotFromDir } from "../src/cli/brief.ts";
import { TOOLS } from "../src/core/tools.ts";
import type { ToolContext } from "../src/core/types.ts";
import { InMemoryStore } from "../src/store/memory.ts";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const NOW = new Date("2026-12-01T12:00:00Z");
const RUNS = Number(process.argv[2] ?? 40);
const QUERIES = ["when is the app v2 launch?", "Sleep Coach monthly price", "who handles partnerships", "what did we decide about onboarding"];
const q = (i: number): string => QUERIES[i % QUERIES.length] ?? "";

const snapshot = await snapshotFromDir(join(ROOT, "bench", "corpus"));
const files = Object.fromEntries(snapshot.files.map((f) => [f.path, f.content]));
const search = TOOLS.find((t) => t.name === "memory_search");
if (!search) throw new Error("no memory_search tool");

const FIRST = Object.keys(files).sort()[0] ?? "";
let writes = 0;
/** A new store; with `changed`, one file gains a line, as after a write. */
const freshStore = async (changed = true): Promise<InMemoryStore> => {
  const store = new InMemoryStore();
  const content = changed ? { ...files, [FIRST]: `${files[FIRST]}\n- [stated] cpu run ${++writes}\n` } : files;
  await store.seed(content);
  return store;
};
const ctxFor = (store: InMemoryStore): ToolContext => ({ store, actor: { client: "cpu", user: "cpu" }, now: () => NOW });

/** CPU milliseconds (user + system) spent inside one search call. */
async function cpuMs(ctx: ToolContext, query: string): Promise<number> {
  const start = process.cpuUsage();
  await search!.handler(ctx, { query, limit: 5 });
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000;
}

const summary = (xs: number[]): string => {
  const s = [...xs].sort((a, b) => a - b);
  const at = (i: number): string => (s[i] ?? NaN).toFixed(1);
  return `median ${at(Math.floor(s.length / 2))} ms, range ${at(0)} to ${at(s.length - 1)} ms`;
};

// Warm the JIT so the first runs do not count compilation.
for (let i = 0; i < 10; i++) await cpuMs(ctxFor(await freshStore()), q(i));

const fresh: number[] = [];
for (let i = 0; i < RUNS; i++) fresh.push(await cpuMs(ctxFor(await freshStore()), q(i)));

const shared = ctxFor(await freshStore(false));
await cpuMs(shared, q(0));
const cached: number[] = [];
for (let i = 0; i < RUNS; i++) cached.push(await cpuMs(shared, q(i)));

// A memory_write overwrite of a fictional file just under the 64 KB limit, into a fresh store each time.
const bigBody = Array.from({ length: 480 }, (_, i) => `- [stated] Snoozly note ${i}: the sleep coach plan reviews bedtime routines weekly with Alex Example. <!-- by:cpu at:2026-11-02 -->`).join("\n");
const bigFile = `---\nname: notes\ndescription: Fictional notes for the CPU check.\n---\n${bigBody}\n`;
const write = TOOLS.find((t) => t.name === "memory_write");
if (!write) throw new Error("no memory_write tool");
const writeMs: number[] = [];
for (let i = 0; i < RUNS + 10; i++) {
  const store = await freshStore(false);
  await store.seed({ "areas/notes.md": bigFile });
  const version = (await store.get("areas/notes.md"))!.version;
  const start = process.cpuUsage();
  await write.handler(ctxFor(store), { path: "areas/notes.md", content: bigFile.replace("note 0:", "note zero:"), version });
  const used = process.cpuUsage(start);
  if (i >= 10) writeMs.push((used.user + used.system) / 1000);
}

process.stdout.write(
  [
    `Lexical memory_search, ${snapshot.files.length} files, ${RUNS} runs each, Node ${process.version}, ${arch()}, ${cpus()[0]?.model ?? "unknown CPU"}`,
    `after a write: ${summary(fresh)}`,
    `cached:        ${summary(cached)}`,
    `memory_write of a ${Math.round(bigFile.length / 1024)} KB file: ${summary(writeMs)}`,
    "",
  ].join("\n"),
);
