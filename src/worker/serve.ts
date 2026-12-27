// The work behind a verified request, the same wherever it runs: in the memory object, or in the Worker when there is
// none. Nothing here decides who may call: the Worker's entry point and engine.ts do that first.
//
// Each request gets its own server and ToolContext, built from its own caller, so nothing about one user can reach
// another's request, also when many run at once in one object.
import { createMcpHandler } from "agents/mcp/server";
import type { ToolContext } from "../core/types.ts";
import { buildServer } from "../mcp/register.ts";
import { GitHubStore } from "../store/github.ts";
import { D1RunStore } from "../store/runs-d1.ts";
import { isLoopbackHost } from "./allowlist.ts";
import type { Props } from "./auth.ts";
import { loadConfig, type WorkerConfig } from "./config.ts";
import { fileDepsFromEnv } from "./files.ts";
import { nightly } from "./nightly.ts";
import { nightlyIndex, retrievalDepsFromEnv } from "./retrieval.ts";
import { VERSION } from "./version.ts";

// The store holds the storage token (a server secret, the same for every user) and a 30-second
// snapshot of the one shared memory repo. Reusing it lets that cache work across requests; it holds
// no per-user state, because the actor is passed with every write.
let cachedStore: { key: string; store: GitHubStore } | undefined;

export function storeFor(cfg: WorkerConfig): GitHubStore {
  const key = JSON.stringify([cfg.memoryRepo, cfg.memoryBranch, cfg.commitAuthor ?? null, cfg.memoryGithubToken]);
  if (cachedStore?.key !== key) {
    cachedStore = {
      key,
      store: new GitHubStore({
        owner: cfg.memoryRepo.owner,
        repo: cfg.memoryRepo.repo,
        branch: cfg.memoryBranch,
        token: cfg.memoryGithubToken,
        ...(cfg.commitAuthor ? { author: cfg.commitAuthor } : {}),
      }),
    };
  }
  return cachedStore.store;
}

/** Whether the body is a JSON-RPC batch: its first character that is not white space is "[". Leaves the request unread. */
async function isBatch(request: Request): Promise<boolean> {
  const body = request.clone().body as ReadableStream<Uint8Array> | null;
  if (!body) return false;
  const reader = body.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>).getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return false;
      const text = value.trimStart();
      if (text !== "") return text.startsWith("[");
    }
  } catch {
    return false; // a body that cannot be read is the handler's to refuse
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/** One MCP request for a caller whose token, allowlist entry and scope have been checked. */
export async function serveMcp(request: Request, env: Env, ctx: ExecutionContext, cfg: WorkerConfig, props: Props, where: "engine" | "worker"): Promise<Response> {
  const store = storeFor(cfg);
  // A batch may hold a write after a search. Should Cloudflare count a reconcile's calls as external ones, of which the
  // free plan allows 50, that write could fail. A later search starts the reconcile.
  const retrieval = retrievalDepsFromEnv(env, store, ctx, { reconcile: !(await isBatch(request)) });
  const { files, problem: filesProblem } = fileDepsFromEnv(env, cfg.resource, props.githubId);
  const toolContext: ToolContext = {
    store,
    actor: { client: props.client, user: props.login, userId: Number(props.githubId) },
    now: () => new Date(),
    ...(retrieval ? { retrieval } : {}),
    ...(env.RUNS_DB ? { runs: new D1RunStore(env.RUNS_DB) } : {}),
    ...(files ? { files } : {}),
    ...(filesProblem ? { filesProblem } : {}),
  };
  const host = new URL(cfg.resource).hostname;
  const loopback = isLoopbackHost(host);
  // memory_brief on a large memory uses more CPU than a Workers Free request may, and the isolate that is killed for it
  // takes other calls down too. So a deployed Worker offers it only through the object.
  const brief = where === "engine" || loopback;
  const handler = createMcpHandler(() => buildServer(() => toolContext, { version: VERSION, brief }), {
    route: "/mcp",
    // Pin the Host header to the configured resource (covers custom domains); keep the
    // library's localhost defaults for wrangler dev.
    ...(loopback ? {} : { allowedHostnames: [host] }),
  });
  return handler(request, env, ctx);
}

/** Work for cron triggers, in order. A nightly job goes in this list and nowhere else. */
export const SCHEDULED_JOBS: ((env: Env, cfg: WorkerConfig, at: Date) => Promise<unknown>)[] = [
  (env, cfg, at) => nightly(env, storeFor(cfg), at),
  (env, cfg, at) => nightlyIndex(env, storeFor(cfg), at),
];

/** These jobs read the whole memory, so like memory_brief they run on a deployed Worker only through the object. */
export async function serveScheduled(env: Env, at: Date, where: "engine" | "worker"): Promise<void> {
  const result = loadConfig(env);
  if (!result.ok) return console.error(`scheduled work skipped, server not configured: ${result.problems.join("; ")}`);
  if (where === "worker" && !isLoopbackHost(new URL(result.config.resource).hostname)) {
    return console.log('[mcp-commonplace] scheduled work skipped: it needs the memory object (bound, and USE_MEMORY_ENGINE not "off")');
  }
  for (const job of SCHEDULED_JOBS) await job(env, result.config, at);
}
