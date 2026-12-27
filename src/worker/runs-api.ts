// Read-only HTTP view of live run state for dashboards (contract A, docs/runs.md):
//   GET /api/runs and GET /api/runs/:id, with a Bearer token from this server's own OAuth.
//
// Why this is not one of the provider's apiRoutes: tokens are bound to the resource ".../mcp", and the
// library only protects paths under a token's resource, so /api cannot be an apiRoute without widening
// that resource (and with it every token's audience). Instead these paths reach the provider's default
// handler and the token is checked here, at least as strictly as on /mcp: it must be a live token this
// server issued, bound to exactly this server's /mcp resource, presented on that resource's origin, for
// an account still on the allowlist, with the memory scope.
import { listQuery } from "../core/runs/query.ts";
import { LIMITS_RUNS as L } from "../core/runs/types.ts";
import { D1RunStore } from "../store/runs-d1.ts";
import { isAllowed } from "./allowlist.ts";
import { readProps, SCOPE } from "./auth.ts";
import type { WorkerConfig } from "./config.ts";
import { forward } from "./engine-client.ts";

export function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

/** CORS for the origins in DASHBOARD_ORIGINS only. Never "*" and never credentials: the token is a header. */
function corsHeaders(request: Request, cfg: WorkerConfig): Record<string, string> {
  const origin = request.headers.get("Origin");
  const headers: Record<string, string> = { "Cache-Control": "no-store", Vary: "Origin" };
  if (origin !== null && cfg.dashboardOrigins?.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Expose-Headers"] = "WWW-Authenticate";
  }
  return headers;
}

export async function runsApi(
  request: Request,
  env: Env,
  cfg: WorkerConfig,
): Promise<Response> {
  const headers = corsHeaders(request, cfg);
  const fail = (status: number, error: string, message: string, extra: Record<string, string> = {}) =>
    Response.json({ error, message }, { status, headers: { ...headers, ...extra } });

  if (request.method === "OPTIONS") {
    const preflight: Record<string, string> = headers["Access-Control-Allow-Origin"]
      ? { "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "Authorization", "Access-Control-Max-Age": "600" }
      : {};
    return new Response(null, { status: 204, headers: { ...headers, ...preflight, Allow: "GET, OPTIONS" } });
  }
  if (request.method !== "GET") return fail(405, "method_not_allowed", "This API is read only.", { Allow: "GET, OPTIONS" });

  const url = new URL(request.url);
  const resource = new URL(cfg.resource);
  const metadata = `${resource.origin}/.well-known/oauth-protected-resource${resource.pathname}`;
  const challenge = (error?: string) => ({
    "WWW-Authenticate": `Bearer ${error ? `error="${error}", ` : ""}resource_metadata="${metadata}", scope="${SCOPE}"`,
  });

  const bearer = /^Bearer[\t ]+([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (bearer === undefined) return fail(401, "unauthorised", "Send a Bearer token from this server's sign-in.", challenge());

  try {
    const token = bearer.length <= 512 ? await env.OAUTH_PROVIDER.unwrapToken<unknown>(bearer) : null;
    if (!token || url.origin !== resource.origin || ![token.audience].flat().includes(cfg.resource)) {
      return fail(401, "invalid_token", "The access token is invalid, expired or for another server.", challenge("invalid_token"));
    }
    // Re-checked on every request, so removing an id cuts off live tokens at once.
    const props = readProps(token.grant.props);
    if (!props || !isAllowed(cfg.allowedGithubIds, props.githubId)) {
      return fail(403, "forbidden", "This GitHub account is not allowed on this server.");
    }
    if (!token.scope.includes(SCOPE)) return fail(403, "insufficient_scope", "The token lacks the memory scope.", challenge("insufficient_scope"));

    const answer = (await forward(request, env, { kind: "runs", props })) ?? (await serveRuns(url, Number(props.githubId), env.RUNS_DB));
    const out = new Response(answer.body, answer);
    for (const [name, value] of Object.entries(headers)) out.headers.set(name, value);
    return out;
  } catch (err) {
    console.error(`runs API failed (${err instanceof Error ? err.name : typeof err})`);
    return fail(500, "server_error", "The request could not be completed. Try again shortly.");
  }
}

/** The answer to a checked request for `owner`'s runs, before the CORS headers. Runs in the memory object when there is one. */
export async function serveRuns(url: URL, owner: number, db: D1Database | undefined): Promise<Response> {
  const fail = (status: number, error: string, message: string): Response => Response.json({ error, message }, { status });
  try {
    const match = /^\/api\/runs(?:\/([A-Za-z0-9_-]{1,64}))?$/.exec(url.pathname);
    if (!match) return fail(404, "not_found", "No such resource.");
    if (!db) return fail(503, "not_configured", "Live run state is not set up on this server (no RUNS_DB binding).");

    const store = new D1RunStore(db);
    if (match[1] !== undefined) {
      const found = await store.get(owner, match[1], L.maxEventsReturned);
      if (!found) return fail(404, "not_found", "No run with that id.");
      return Response.json({ run: found.run, events: found.events, events_truncated: found.truncated });
    }
    const query = listQuery(url.searchParams);
    if (typeof query === "string") return fail(400, "invalid_request", query);
    return Response.json({ runs: await store.list(owner, query) });
  } catch (err) {
    console.error(`runs API failed (${err instanceof Error ? err.name : typeof err})`);
    return fail(500, "server_error", "The request could not be completed. Try again shortly.");
  }
}
