// A short-lived test Worker that runs the repo's own code inside workerd, so Cloudflare's analytics can measure
// CPU time per request and the subrequests each request really makes. It bundles the fictional benchmark corpus
// (scripts/live-check/corpus.generated.json, written by build-corpus.ts) in place of a memory repo, and has no
// OAuth and no GitHub access. Every request needs the x-check-token header (a secret of 32 or more characters).
// Deploy it under its own name with its own Vectorize index and KV namespace, never in place of an
// mcp-commonplace Worker, and delete all three afterwards. scripts/live-check/measure.ts drives it.
//
// With wrangler (pass -c to every Worker command, so the repo's own wrangler.toml, named mcp-commonplace, is never
// used):
//   node scripts/live-check/build-corpus.ts
//   npx wrangler vectorize create mcp-commonplace-measure --dimensions=384 --metric=cosine --no-update-config
//   npx wrangler kv namespace create mcp-commonplace-measure-INDEX_KV --no-update-config   (note the id it prints)
//   save scripts/live-check/measure.wrangler.toml (git-ignored) with name = "mcp-commonplace-measure",
//     main = "measure-worker.ts", compatibility_date = "2026-12-01", compatibility_flags = ["nodejs_compat"],
//     [ai] binding = "AI"; [[vectorize]] binding = "VECTORIZE", index_name = "mcp-commonplace-measure";
//     [[kv_namespaces]] binding = "INDEX_KV", id = <the id above>; [observability] enabled = true
//   npx wrangler deploy -c scripts/live-check/measure.wrangler.toml
//   npx wrangler secret put CHECK_TOKEN -c scripts/live-check/measure.wrangler.toml   (32 or more characters)
// Afterwards: npx wrangler delete -c scripts/live-check/measure.wrangler.toml,
//   npx wrangler vectorize delete mcp-commonplace-measure and npx wrangler kv namespace delete --namespace-id <id>.
//
// GET /seed                    builds the in-memory store only (the baseline every other route also pays)
// GET /search?q=&fresh=0|1     memory_search, lexical; fresh=1 adds a line first, so the search index is rebuilt
// GET /hybrid?q=               memory_search, hybrid, with the production deps and ExecutionContext, so the
//                              self-heal reconcile runs in waitUntil exactly as on a real Worker
// GET /reconcile               one reconcile pass, awaited; returns the code's own subrequest count
// GET /append                  memory_append of one new line with the production onWrite, awaited
// GET /write-large             memory_write of a fictional file of about 61 KB
import { TOOLS } from "../../src/core/tools.ts";
import type { ToolContext } from "../../src/core/types.ts";
import type { AiLike, KvLike, VectorizeLike } from "../../src/store/index/workers-ai.ts";
import { InMemoryStore } from "../../src/store/memory.ts";
import { reconcile, retrievalDepsFromEnv } from "../../src/worker/retrieval.ts";
import corpus from "./corpus.generated.json";

interface MeasureEnv {
  AI: Ai;
  VECTORIZE: VectorizeIndex;
  INDEX_KV: KVNamespace;
  CHECK_TOKEN: string;
}

const NOW = new Date("2026-12-01T12:00:00Z");
const FILES = corpus as Record<string, string>;
const BIG = `---\nname: notes\ndescription: Fictional notes for the CPU check.\n---\n${Array.from(
  { length: 480 },
  (_, i) => `- [stated] Snoozly note ${i}: the sleep coach plan reviews bedtime routines weekly with Alex Example. <!-- by:cpu at:2026-11-02 -->`,
).join("\n")}\n`;

function sameToken(given: string | null, expected: string): boolean {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

async function storeWith(extra?: Record<string, string>): Promise<InMemoryStore> {
  const store = new InMemoryStore();
  await store.seed({ ...FILES, ...extra });
  return store;
}

const tool = (name: string) => {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};
const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

export default {
  async fetch(request: Request, env: MeasureEnv, ctx: ExecutionContext): Promise<Response> {
    if (!env.CHECK_TOKEN || env.CHECK_TOKEN.length < 32) return json({ error: "not configured" }, 500);
    if (!sameToken(request.headers.get("x-check-token"), env.CHECK_TOKEN)) return json({ error: "not found" }, 404);
    const url = new URL(request.url);
    const q = url.searchParams.get("q") ?? "when is the app v2 launch?";
    const actor = { client: "measure", user: "measure" };
    try {
      if (url.pathname === "/seed") {
        await storeWith();
        return json({ ok: true });
      }
      if (url.pathname === "/search") {
        const fresh = url.searchParams.get("fresh") === "1";
        const extra = fresh ? { "topics/cpu.md": `- [stated] CPU check line ${crypto.randomUUID()}.\n` } : undefined;
        const store = await storeWith(extra);
        const c: ToolContext = { store, actor, now: () => NOW };
        const out = await tool("memory_search").handler(c, { query: q, limit: 5, mode: "lexical" });
        return json({ n: (out.data?.results as unknown[] | undefined)?.length ?? 0 });
      }
      if (url.pathname === "/hybrid") {
        const store = await storeWith();
        const deps = retrievalDepsFromEnv(env as unknown as Env, store, ctx);
        const c: ToolContext = { store, actor, now: () => NOW, ...(deps ? { retrieval: deps } : {}) };
        const out = await tool("memory_search").handler(c, { query: q, limit: 5, mode: "hybrid" });
        return json({ n: (out.data?.results as unknown[] | undefined)?.length ?? 0, mode: out.data?.mode ?? null });
      }
      if (url.pathname === "/reconcile") {
        const store = await storeWith();
        const r = await reconcile(
          { store, ai: env.AI as unknown as AiLike, vectorize: env.VECTORIZE as unknown as VectorizeLike, kv: env.INDEX_KV as unknown as KvLike },
          NOW,
        );
        return json(r);
      }
      if (url.pathname === "/append") {
        const store = await storeWith();
        const deps = retrievalDepsFromEnv(env as unknown as Env, store);
        const c: ToolContext = { store, actor, now: () => NOW, ...(deps ? { retrieval: deps } : {}) };
        await tool("memory_append").handler(c, { path: "topics/cpu.md", lines: [`[stated] CPU append line ${crypto.randomUUID()}.`] });
        return json({ ok: true });
      }
      if (url.pathname === "/write-large") {
        const store = await storeWith({ "areas/notes.md": BIG });
        const version = (await store.get("areas/notes.md"))?.version;
        const c: ToolContext = { store, actor, now: () => NOW };
        await tool("memory_write").handler(c, { path: "areas/notes.md", content: BIG.replace("note 0:", "note zero:"), version });
        return json({ ok: true });
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 500);
    }
  },
};
