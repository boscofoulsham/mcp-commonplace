// The Worker scripts/engine-check/run.ts starts in local workerd: the real entry point (src/worker/index.ts) at the
// made-up address in MCP_RESOURCE, so it runs with a deployed Worker's rules, with GitHub's API and sign-in replaced by
// the script's stand-in. For local use only: never deploy it.
import worker, { MemoryEngine as RealEngine } from "../../src/worker/index.ts";

type CheckEnv = Env & { FAKE_GITHUB: string };

const realFetch = globalThis.fetch;
let github = "";
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== "api.github.com" && url.hostname !== "github.com") throw new Error(`unexpected request to ${url.hostname}`);
  return realFetch(`${github}/${url.hostname}${url.pathname}${url.search}`, init);
}) as typeof fetch;

/** The real object, plus two requests that ask when it started and end it. */
export class MemoryEngine extends RealEngine {
  readonly #started = crypto.randomUUID();
  #requests = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    github = (env as CheckEnv).FAKE_GITHUB;
  }

  override async fetch(request: Request): Promise<Response> {
    const { hostname, pathname } = new URL(request.url);
    if (hostname === "check") {
      if (pathname === "/abort") this.ctx.abort("engine-check");
      return Response.json({ started: this.#started, requests: this.#requests });
    }
    this.#requests++;
    return super.fetch(request);
  }
}

export default {
  async fetch(request: Request, env: CheckEnv, ctx: ExecutionContext): Promise<Response> {
    github = env.FAKE_GITHUB;
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__check/")) {
      const ns = env.MEMORY_ENGINE;
      if (!ns) return new Response("up");
      try {
        return await ns.get(ns.idFromName("memory")).fetch(`http://check/${url.pathname.slice("/__check/".length)}`);
      } catch {
        return new Response("ended");
      }
    }
    const resource = new URL(env.MCP_RESOURCE);
    const headers = new Headers(request.headers);
    headers.set("Host", headers.get("X-Check-Host") ?? resource.host);
    return worker.fetch(new Request(resource.origin + url.pathname + url.search, new Request(request, { headers })), env, ctx);
  },
  /** wrangler dev calls this for a request to /cdn-cgi/handler/scheduled. */
  async scheduled(controller: ScheduledController, env: CheckEnv): Promise<void> {
    github = env.FAKE_GITHUB;
    await worker.scheduled(controller, env);
  },
} satisfies ExportedHandler<CheckEnv>;
