// Worker entry point: OAuth 2.1 authorisation server (workers-oauth-provider) in front of a
// stateless MCP endpoint at /mcp (createMcpHandler from agents/mcp/server, MCP SDK v2).
//
// Decisions:
// - The provider is built lazily from the request's env, not at module scope with `env` from
//   "cloudflare:workers" as the agents docs show. The OAuthProvider constructor throws on an invalid
//   resource URL, which would stop the Worker from starting with an opaque error; validating config
//   first lets a misconfigured Worker answer with a clear 500 instead. One provider per resource URL
//   is cached for the isolate; it holds configuration only, never per-user state.
// - CIMD (clientIdMetadataDocumentEnabled) is off. Claude falls back to Dynamic Client Registration
//   when the server does not advertise CIMD, and enabling it would add outbound fetches of
//   client-chosen URLs (plus the global_fetch_strictly_public flag) for no gain here: the redirect
//   host allowlist, not the client's identity, is what stops codes reaching a stranger.
// - The work itself is in serve.ts. It runs in the memory object (engine.ts) when that is bound and switched on, and
//   here otherwise. This file only decides who may ask.
// - Each MCP request gets its own handler, server and ToolContext, built from that request's
//   props, so no user, token or label can leak into another request.
// - v2 hybrid search: the retrieval dependencies are built per request from the optional AI and
//   VECTORIZE bindings (undefined without them, so search stays lexical), and only after the
//   allowlist and scope checks, so a refused request never touches Workers AI or Vectorize.
// - File storage (optional, R2): /files/upload/<token> and /files/download/<token> are served
//   here, before the OAuth provider, because the agent that uses them has a signed URL, not an
//   OAuth token (src/worker/files.ts). Tools get file deps bound to the caller's GitHub id.
// - Optional rate limiting (rate-limit.ts): AUTH_RATE_LIMITER is checked before the provider, so a
//   refused sign-in, token or registration request never reaches KV; MCP_RATE_LIMITER is checked per
//   user after the allowlist and scope checks. Without the bindings neither check runs.
import { insufficientScope, OAuthProvider, type OAuthResourceAuth } from "@cloudflare/workers-oauth-provider";
import { isAllowed } from "./allowlist.ts";
import { authHandler, readProps, SCOPE } from "./auth.ts";
import { loadConfig, NOT_CONFIGURED_MESSAGE } from "./config.ts";
import { errorResponse } from "./consent-page.ts";
import { isApiPath, runsApi } from "./runs-api.ts";
import { engine, forward } from "./engine-client.ts";
import { checkUpload, FILES_PREFIX, fileRouteDepsFromEnv, handleFileRequest } from "./files.ts";
import { serveMcp, serveScheduled } from "./serve.ts";
import { limitAuthRequest, mcpTooManyRequests, underLimit } from "./rate-limit.ts";

// The Durable Object class must be exported here for its binding to work. Export nothing else but the handler: see
// version.ts for what happened when a plain value was.
export { MemoryEngine } from "./engine.ts";

function jsonError(status: number, error: string, message: string): Response {
  return Response.json({ error, message }, { status, headers: { "Cache-Control": "no-store" } });
}

export const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const result = loadConfig(env);
    if (!result.ok) return jsonError(500, "server_not_configured", NOT_CONFIGURED_MESSAGE);
    const cfg = result.config;

    // Re-check the allowlist on every request, so removing an id cuts off live tokens at once.
    const props = readProps(ctx.props);
    if (!props || !isAllowed(cfg.allowedGithubIds, props.githubId)) {
      return jsonError(403, "forbidden", "This GitHub account is not allowed on this server.");
    }
    // The provider sets ctx.auth for every token it verified; without it, refuse rather than skip the scope check.
    const auth = (ctx as ExecutionContext & { auth?: OAuthResourceAuth }).auth;
    if (!auth) return jsonError(403, "forbidden", "This request was not authorised.");
    if (!auth.scope.includes(SCOPE)) return insufficientScope(auth, [SCOPE]);
    // Per user, after the checks above, so the key is a verified id. No binding, no check.
    if (!(await underLimit(env.MCP_RATE_LIMITER, props.githubId, "MCP_RATE_LIMITER"))) {
      console.warn("rate limited: mcp");
      return mcpTooManyRequests();
    }

    // subscriptions/listen holds its answer open for as long as the client likes. That is free in the Worker, and would
    // keep the object in memory and off hibernation. The header must name the body's method, or the MCP library refuses the request.
    const listens = request.headers.get("Mcp-Method") === "subscriptions/listen";
    const answer = listens ? null : await forward(request, env, { kind: "mcp", props });
    return answer ?? serveMcp(request, env, ctx, cfg, props, "worker");
  },
};

/** Everything that is not /mcp or an OAuth endpoint: the read-only run API, then the sign-in pages. */
const defaultHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (isApiPath(new URL(request.url).pathname)) {
      const result = loadConfig(env);
      if (!result.ok) return jsonError(500, "server_not_configured", NOT_CONFIGURED_MESSAGE);
      return runsApi(request, env, result.config);
    }
    return authHandler.fetch(request, env, ctx);
  },
};

export function createProvider(resource: string): OAuthProvider<Env> {
  return new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler,
    defaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: [SCOPE],
    requiredScopes: [SCOPE],
    accessTokenTTL: 8 * 3600,
    refreshTokenTTL: 30 * 86400,
    resourceMetadata: { resource, resource_name: "mcp-commonplace memory" },
  });
}

let provider: { resource: string; instance: OAuthProvider<Env> } | undefined;

function providerFor(resource: string): OAuthProvider<Env> {
  if (provider?.resource !== resource) provider = { resource, instance: createProvider(resource) };
  return provider.instance;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const limited = await limitAuthRequest(request, env.AUTH_RATE_LIMITER);
    if (limited) return limited;
    const result = loadConfig(env);
    if (!result.ok) {
      const url = new URL(request.url);
      if (url.pathname === "/") return authHandler.fetch(request, env, ctx);
      console.error(`server not configured: ${result.problems.join("; ")}`);
      return url.pathname === "/mcp" || url.pathname.startsWith("/mcp/") || isApiPath(url.pathname)
        ? jsonError(500, "server_not_configured", NOT_CONFIGURED_MESSAGE)
        : errorResponse(NOT_CONFIGURED_MESSAGE, 500);
    }
    if (new URL(request.url).pathname.startsWith(FILES_PREFIX)) {
      const routes = fileRouteDepsFromEnv(env, result.config.allowedGithubIds);
      if (!routes) return jsonError(404, "not_found", "File storage is not set up on this server.");
      // Hashing an upload is the only real work here, and it goes to the object once the signed URL has been checked.
      // Downloads stream straight from R2.
      if (request.method !== "PUT") return handleFileRequest(request, routes);
      const checked = await checkUpload(request, routes);
      if (checked instanceof Response) return checked;
      return (await forward(request, env, { kind: "upload" })) ?? handleFileRequest(request, routes);
    }
    let instance: OAuthProvider<Env>;
    try {
      instance = providerFor(result.config.resource);
    } catch (err) {
      console.error(`server not configured: OAuth provider rejected its options (${err instanceof Error ? err.message : "unknown"})`);
      return errorResponse(NOT_CONFIGURED_MESSAGE, 500);
    }
    return instance.fetch(request, env, ctx);
  },
  /** Cron triggers ([triggers] in wrangler.toml): the work is SCHEDULED_JOBS in serve.ts, done in the object. Skipped without it. */
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const object = engine(env);
    await (object ? object.runScheduled(controller.scheduledTime) : serveScheduled(env, new Date(controller.scheduledTime), "worker"));
  },
} satisfies ExportedHandler<Env>;
