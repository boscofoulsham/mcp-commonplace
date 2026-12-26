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
// - Each MCP request gets its own handler, server and ToolContext, built from that request's
//   props, so no user, token or label can leak into another request.
// - v2 hybrid search: the retrieval dependencies are built per request from the optional AI and
//   VECTORIZE bindings (undefined without them, so search stays lexical), and only after the
//   allowlist and scope checks, so a refused request never touches Workers AI or Vectorize.
// - File storage (optional, R2): /files/upload/<token> and /files/download/<token> are served
//   here, before the OAuth provider, because the agent that uses them has a signed URL, not an
//   OAuth token (src/worker/files.ts). Tools get file deps bound to the caller's GitHub id.
import { insufficientScope, OAuthProvider, type OAuthResourceAuth } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import type { ToolContext } from "../core/types.ts";
import { buildServer } from "../mcp/register.ts";
import { GitHubStore } from "../store/github.ts";
import { D1RunStore } from "../store/runs-d1.ts";
import { retrievalDepsFromEnv } from "./retrieval.ts";
import { DEFAULT_CLIENT_LABEL, isAllowed, isLoopbackHost, isValidClientLabel } from "./allowlist.ts";
import { authHandler, SCOPE, type Props } from "./auth.ts";
import { loadConfig, NOT_CONFIGURED_MESSAGE, type WorkerConfig } from "./config.ts";
import { errorResponse } from "./consent-page.ts";
import { nightly } from "./nightly.ts";
import { isApiPath, runsApi } from "./runs-api.ts";
import { VERSION } from "./version.ts";
import { FILES_PREFIX, fileDepsFromEnv, fileRouteDepsFromEnv, handleFileRequest } from "./files.ts";

function jsonError(status: number, error: string, message: string): Response {
  return Response.json({ error, message }, { status, headers: { "Cache-Control": "no-store" } });
}

/** Props from the token, checked for shape. Older or malformed grants are refused. */
export function readProps(raw: unknown): Props | null {
  if (typeof raw !== "object" || raw === null) return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.githubId !== "string" || typeof p.login !== "string") return null;
  const client = isValidClientLabel(p.client) ? p.client : DEFAULT_CLIENT_LABEL;
  return { githubId: p.githubId, login: p.login, client };
}

// The store holds the storage token (a server secret, the same for every user) and a 30-second
// snapshot of the one shared memory repo. Reusing it lets that cache work across requests; it holds
// no per-user state, because the actor is passed with every write.
let cachedStore: { key: string; store: GitHubStore } | undefined;

function storeFor(cfg: WorkerConfig): GitHubStore {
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

    const store = storeFor(cfg);
    const retrieval = retrievalDepsFromEnv(env, store, ctx);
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
    const handler = createMcpHandler(() => buildServer(() => toolContext, { version: VERSION }), {
      route: "/mcp",
      // Pin the Host header to the configured resource (covers custom domains); keep the
      // library's localhost defaults for wrangler dev.
      ...(isLoopbackHost(host) ? {} : { allowedHostnames: [host] }),
    });
    return handler(request, env, ctx);
  },
};

/** Everything that is not /mcp or an OAuth endpoint: the read-only run API, then the sign-in pages. */
const defaultHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (isApiPath(new URL(request.url).pathname)) {
      const result = loadConfig(env);
      if (!result.ok) return jsonError(500, "server_not_configured", NOT_CONFIGURED_MESSAGE);
      return runsApi(request, env, result.config, readProps);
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
      return handleFileRequest(request, routes);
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
  /** The nightly tidy ([triggers] in wrangler.toml). */
  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const result = loadConfig(env);
    if (!result.ok) return console.error(`nightly tidy: server not configured: ${result.problems.join("; ")}`);
    await nightly(env, storeFor(result.config), new Date(controller.scheduledTime));
  },
} satisfies ExportedHandler<Env>;
