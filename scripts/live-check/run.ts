// Runs the v2 hybrid-search path against real Cloudflare services through the short-lived test Worker in
// proxy-worker.js, using the repo's own production code: WorkersAiEmbedder, WorkersAiReranker,
// VectorizeVectorIndex, KvPathManifest, reconcile() and retrievalDepsFromEnv(). The corpus and queries are the
// fictional benchmark ones. Usage:
//   LIVE_CHECK_URL=https://<test-worker-host> LIVE_CHECK_TOKEN=<token> node scripts/live-check/run.ts [--write-only]
// Writes bench/results/live-check.json and prints a summary. --write-only reruns only the last step (a write
// through the production onWrite hook, then searching until Vectorize serves it) and updates that field,
// stamped with its own date, and the note. What it does not cover: the code runs in Node, not
// in workerd, so Workers CPU time and the platform's own subrequest limit are not measured here (measure-worker.ts
// and measure.ts measure them inside workerd); each binding call is
// one HTTP request to the test Worker, and reconcile's own meter counts subrequests as the Worker would.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { searchMemory, mrr, ndcgAtK, recallAtK, V2_PIPELINE } from "../../src/core/retrieval/index.ts";
import { TOOLS } from "../../src/core/tools.ts";
import type { RetrievalDeps, ToolContext } from "../../src/core/types.ts";
import { LocalEmbedder, DEFAULT_CACHE_DIR } from "../../src/store/index/local.ts";
import { desiredVectorIds } from "../../src/store/index/sync.ts";
import {
  KvPathManifest,
  VectorizeVectorIndex,
  WorkersAiEmbedder,
  WorkersAiReranker,
  type AiLike,
  type KvLike,
  type VectorizeLike,
} from "../../src/store/index/workers-ai.ts";
import { InMemoryStore } from "../../src/store/memory.ts";
import { RECONCILE_SUBREQUEST_BUDGET, reconcile, retrievalDepsFromEnv } from "../../src/worker/retrieval.ts";
import { BENCH_NOW, BENCH_ROOT, REPO_ROOT } from "../../bench/env.ts";
import { loadBench } from "../../bench/load.ts";
import { RESULT_DEPTH } from "../../bench/system-names.ts";
import { mean } from "../../bench/stats.ts";

const URL_BASE = process.env.LIVE_CHECK_URL;
const TOKEN = process.env.LIVE_CHECK_TOKEN;
if (!URL_BASE || !TOKEN) {
  process.stderr.write("Set LIVE_CHECK_URL and LIVE_CHECK_TOKEN (see the comment at the top of this file).\n");
  process.exit(2);
}

async function call(op: string, body: unknown): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${URL_BASE}/${op}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-check-token": TOKEN as string,
      },
      body: JSON.stringify(body, (_k, v: unknown) => (v instanceof Float32Array ? Array.from(v) : v)),
    });
    const out = (await res.json().catch(() => ({ error: `HTTP ${res.status}` }))) as {
      result?: unknown;
      error?: string;
    };
    if (res.ok) return out.result;
    if (attempt >= 3) throw new Error(`${op}: ${out.error ?? res.status}`);
    await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
}

const ai: AiLike = { run: (model, inputs) => call("ai", { model, inputs }) };
const vectorize: VectorizeLike = {
  query: (vector, options) => call("vz/query", { vector, options }) as ReturnType<VectorizeLike["query"]>,
  upsert: (vectors) => call("vz/upsert", { vectors }),
  deleteByIds: (ids) => call("vz/delete", { ids }),
};
const kv: KvLike = {
  get: (key) => call("kv/get", { key }) as Promise<string | null>,
  put: async (key, value, options) => void (await call("kv/put", { key, value, options })),
  delete: async (key) => void (await call("kv/delete", { key })),
  list: (options) => call("kv/list", { options }) as ReturnType<KvLike["list"]>,
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (s: string) => process.stderr.write(`${s}\n`);

const WRITE_ONLY = process.argv.includes("--write-only");
const NOTE =
  "Production adapters and search code run in Node against real Workers AI, Vectorize and KV through a test Worker; Workers CPU time and the platform subrequest limit are not measured here.";
const OUT = join(REPO_ROOT, "bench", "results", "live-check.json");
const bench = await loadBench(BENCH_ROOT, BENCH_NOW);
const store = new InMemoryStore();
await store.seed(Object.fromEntries(bench.snapshot.files.map((f) => [f.path, f.content])));
const snapshot = await store.snapshot();

const embedder = new WorkersAiEmbedder(ai);
const index = new VectorizeVectorIndex(vectorize, new KvPathManifest(kv));

async function steps1to4() {
  // 1. The self-filling index: real reconcile passes until the index matches the snapshot.
  log("1. reconcile");
  const passes: { paths: number; subrequests: number; complete: boolean }[] = [];
  for (let i = 0; i < 40; i++) {
    const r = await reconcile({ store, ai, vectorize, kv }, BENCH_NOW);
    passes.push({
      paths: r.paths,
      subrequests: r.subrequests,
      complete: r.complete,
    });
    log(`   pass ${i + 1}: ${r.paths} files, ${r.subrequests} subrequests, complete=${r.complete}`);
    if (r.complete) break;
  }
  const expected = (await desiredVectorIds(bench.docs)).length;

  // 2. Vectorize applies writes asynchronously: wait until describe() reports every vector.
  log("2. waiting for Vectorize");
  const waitStart = Date.now();
  let vectorCount = 0;
  while (Date.now() - waitStart < 300_000) {
    vectorCount = ((await call("vz/describe", {})) as { vectorCount?: number }).vectorCount ?? 0;
    if (vectorCount >= expected) break;
    await sleep(5000);
  }
  const visibleAfterMs = Date.now() - waitStart;

  // 3. Search quality on the held-out test split with production embeddings, index and reranker.
  log("3. retrieval, test split");
  const cases = bench.retrieval.filter((c) => c.split === "test");
  const systems: Array<{
    name: string;
    mode: "lexical" | "dense" | "hybrid";
    deps?: RetrievalDeps;
  }> = [
    { name: "bm25", mode: "lexical" },
    { name: "dense", mode: "dense", deps: { embedder, index } },
    { name: "hybrid", mode: "hybrid", deps: { embedder, index } },
    {
      name: "hybrid+rerank",
      mode: "hybrid",
      deps: { embedder, index, reranker: new WorkersAiReranker(ai) },
    },
  ];
  const retrieval: Record<
    string,
    {
      n: number;
      recall5: number | null;
      mrr: number | null;
      ndcg10: number | null;
      degraded: number;
    }
  > = {};
  for (const s of systems) {
    const scored: { r: number; m: number; n: number }[] = [];
    let degraded = 0;
    for (const c of cases) {
      const out = await searchMemory(
        snapshot,
        {
          text: c.query,
          ...(c.asOf ? { asOf: c.asOf } : {}),
          limit: RESULT_DEPTH,
          now: BENCH_NOW,
        },
        s.deps,
        {
          mode: s.mode,
          // These rows are named after the v2 systems. The live index holds the v3 text, so they compare with
          // bench/results/live-check.json only loosely.
          ...V2_PIPELINE,
          rrfK: 60,
        },
      );
      if (out.degraded) degraded++;
      const ranked = [...new Set(out.results.map((r) => r.doc.id))];
      scored.push({
        r: recallAtK(ranked, c.gold, 5),
        m: mrr(ranked, c.gold),
        n: ndcgAtK(ranked, c.gold, 10),
      });
    }
    retrieval[s.name] = {
      n: scored.length,
      recall5: mean(scored.map((x) => x.r)),
      mrr: mean(scored.map((x) => x.m)),
      ndcg10: mean(scored.map((x) => x.n)),
      degraded,
    };
    log(`   ${s.name}: recall@5 ${retrieval[s.name]?.recall5?.toFixed(3)} mrr ${retrieval[s.name]?.mrr?.toFixed(3)} degraded ${degraded}`);
  }

  // 4. Do Workers AI embeddings match the local model the benchmark uses?
  log("4. embedding agreement");
  const sample = bench.docs
    .filter((d) => !d.fileLevel)
    .slice(0, 60)
    .map((d) => d.text);
  const local = new LocalEmbedder({
    modelDir: join(DEFAULT_CACHE_DIR, "models"),
  });
  const [lv, rv] = [await local.embed(sample, "passage"), await embedder.embed(sample, "passage")];
  const cos = lv.map((a, i) => {
    const b = rv[i] as Float32Array;
    let dot = 0;
    for (let j = 0; j < a.length; j++) dot += (a[j] as number) * (b[j] as number);
    return dot;
  });

  return {
    reconcile: {
      passes: passes.length,
      complete: passes.at(-1)?.complete ?? false,
      maxSubrequests: Math.max(...passes.map((p) => p.subrequests)),
      budget: RECONCILE_SUBREQUEST_BUDGET,
    },
    vectorize: { expected, vectorCount, visibleAfterMs },
    retrievalTest: retrieval,
    embeddingAgreement: {
      lines: cos.length,
      meanCosine: mean(cos),
      minCosine: Math.min(...cos),
    },
  };
}

const earlier = WRITE_ONLY ? (JSON.parse(await readFile(OUT, "utf8")) as Record<string, unknown>) : await steps1to4();

// 5. A write through the production onWrite hook becomes searchable.
log("5. write then search");
const env = { AI: ai, VECTORIZE: vectorize, INDEX_KV: kv } as unknown as Env;
const deps = retrievalDepsFromEnv(env, store);
const ctx: ToolContext = {
  store,
  actor: { client: "live-check", user: "live-check" },
  now: () => BENCH_NOW,
  ...(deps ? { retrieval: deps } : {}),
};
// A new line each run, so vectors left by an earlier run cannot answer for this one.
const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
const marker = `The Snoozly office plant is a fiddle-leaf fig called Gerald ${stamp}.`;
const appendTool = TOOLS.find((t) => t.name === "memory_append");
const writeStart = Date.now();
await appendTool?.handler(ctx, {
  path: "topics/office.md",
  lines: [`[stated] ${marker}`],
});
const afterWrite = await store.snapshot();
let foundAfterMs: number | null = null;
while (Date.now() - writeStart < 600_000) {
  const out = await searchMemory(
    afterWrite,
    { text: "what is the office plant called", limit: 5, now: BENCH_NOW },
    { embedder, index },
    { mode: "dense" },
  );
  if (out.results.some((r) => r.doc.text.includes(`Gerald ${stamp}`))) {
    foundAfterMs = Date.now() - writeStart;
    break;
  }
  await sleep(10_000);
}

const report = {
  date: new Date().toISOString(),
  ...earlier,
  note: WRITE_ONLY ? `${NOTE} The top-level date is the full run; writeThenSearch.date is a --write-only rerun of the last step.` : NOTE,
  writeThenSearch: {
    foundAfterMs,
    timeoutMs: 600_000,
    date: new Date().toISOString(),
  },
};
await writeFile(OUT, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
