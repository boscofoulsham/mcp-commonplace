// The memory object: one Durable Object per instance that does the work of /mcp, /api/runs and file uploads, with the
// 30 seconds of CPU Cloudflare documents for an object's request. src/worker/engine-client.ts is the only way in.
//
// It keeps no state of its own and writes nothing to its SQLite storage: Git, D1 and R2 stay the only stores. What it
// gains is one memory snapshot and one parsed index shared by every chat. Between requests it holds no
// connection, and no timer once background indexing (index-work.ts) has ended, so it can hibernate; what it had in memory is then read again.
import { DurableObject } from "cloudflare:workers";
import { isAllowed } from "./allowlist.ts";
import { readProps } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { readJob, withIds } from "./engine-client.ts";
import { fileRouteDepsFromEnv, handleFileRequest } from "./files.ts";
import { serveRuns } from "./runs-api.ts";
import { serveMcp, serveScheduled } from "./serve.ts";

function refuse(status: number, error: string): Response {
  return Response.json({ error, message: "The memory engine refused this request." }, { status, headers: { "Cache-Control": "no-store" } });
}

/** The class name is part of the live Worker's migrations (wrangler.toml): renaming it needs a migration of its own. */
export class MemoryEngine extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    const job = readJob(request);
    if (!job) return refuse(403, "forbidden");
    const result = loadConfig(this.env);
    if (!result.ok) return refuse(500, "server_not_configured");
    const cfg = result.config;
    if (job.kind === "upload") {
      const routes = fileRouteDepsFromEnv(this.env, cfg.allowedGithubIds);
      return routes ? handleFileRequest(request, routes) : refuse(404, "not_found");
    }
    // The Worker has checked both; a second look costs nothing.
    const props = readProps(job.props);
    if (!props || !isAllowed(cfg.allowedGithubIds, props.githubId)) return refuse(403, "forbidden");
    if (job.kind === "runs") return serveRuns(new URL(request.url), Number(props.githubId), this.env.RUNS_DB);
    const ctx = { props, waitUntil: (p: Promise<unknown>) => this.ctx.waitUntil(p), passThroughOnException: () => undefined } as unknown as ExecutionContext;
    const copy = request.clone();
    return withIds(copy, await serveMcp(request, this.env, ctx, cfg, props, "engine"));
  }

  /** The Worker's cron triggers (SCHEDULED_JOBS in serve.ts). `time` is the scheduled time in milliseconds. */
  async runScheduled(time: number): Promise<void> {
    await serveScheduled(this.env, new Date(time), "engine");
  }
}
