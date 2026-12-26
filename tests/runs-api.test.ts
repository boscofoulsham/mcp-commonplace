// The read-only /api/runs routes behind the real OAuthProvider: a token is obtained exactly as a client
// gets one (register, consent, GitHub sign-in stubbed, code exchange) and then used on /api and /mcp.
// Fictional data only (Snoozly Ltd).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Run } from "../src/core/runs/types.ts";
import { loadConfig } from "../src/worker/config.ts";
import { SqliteD1 } from "./runs-helpers.ts";

vi.mock("../src/store/github.ts", () => ({ GitHubStore: class {} }));

const { default: worker } = await import("../src/worker/index.ts");

const ORIGIN = "https://mcp-commonplace.example.workers.dev";
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const DASHBOARD = "https://dashboard.example.com";

class MemoryKV {
  readonly map = new Map<string, string>();
  async get(key: string, opts?: { type?: string } | string): Promise<unknown> {
    const value = this.map.get(key);
    if (value === undefined) return null;
    return (typeof opts === "string" ? opts : opts?.type) === "json" ? JSON.parse(value) : value;
  }
  async put(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
  async list(opts: { prefix?: string } = {}) {
    const keys = [...this.map.keys()].filter((k) => k.startsWith(opts.prefix ?? "")).map((name) => ({ name }));
    return { keys, list_complete: true };
  }
}

const exec = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    MCP_RESOURCE: RESOURCE,
    ALLOWED_GITHUB_IDS: "1001,1002",
    MEMORY_REPO: "alex-example/memory",
    GITHUB_CLIENT_ID: "Iv1.synthetic",
    GITHUB_CLIENT_SECRET: "synthetic-client-secret",
    MEMORY_GITHUB_TOKEN: "synthetic-storage-token",
    DASHBOARD_ORIGINS: DASHBOARD,
    OAUTH_KV: new MemoryKV(),
    RUNS_DB: new SqliteD1(),
    ...overrides,
  } as unknown as Env;
}

const send = (env: Env, url: string, init?: RequestInit) => worker.fetch(new Request(url, init), env, exec());

const cookies = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

/** The whole OAuth flow for one GitHub user. */
async function signIn(env: Env, githubId = 1001, resource: string | null = RESOURCE): Promise<string> {
  vi.stubGlobal("fetch", async (url: string | URL | Request) =>
    String(url).includes("access_token")
      ? Response.json({ access_token: "synthetic-upstream-token" })
      : Response.json({ id: githubId, login: `user-${githubId}` }),
  );
  const registered = await send(env, `${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Dashboard", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  const { client_id } = (await registered.json()) as { client_id: string };

  const verifier = "v".repeat(64);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const authorize = new URL(`${ORIGIN}/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    scope: "memory",
    state: "s1",
    code_challenge: Buffer.from(digest).toString("base64url"),
    code_challenge_method: "S256",
    ...(resource ? { resource } : {}),
  }).toString();

  const consent = await send(env, authorize.href);
  const form = new URLSearchParams();
  for (const [, name, value] of (await consent.text()).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) {
    form.set(name!, value!);
  }
  form.set("decision", "approve");
  form.set("client_label", "dashboard");
  const approved = await send(env, authorize.href, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookies(consent), origin: ORIGIN },
    body: form.toString(),
  });
  const upstream = new URL(approved.headers.get("Location")!);
  const back = await send(env, `${ORIGIN}/callback?code=synthetic&state=${upstream.searchParams.get("state")}`, {
    headers: { cookie: cookies(approved) },
  });
  const code = new URL(back.headers.get("Location")!).searchParams.get("code")!;
  const token = await send(env, `${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id, redirect_uri: REDIRECT, code_verifier: verifier }).toString(),
  });
  const { access_token } = (await token.json()) as { access_token: string };
  vi.unstubAllGlobals();
  return access_token;
}

/** Call a tool over /mcp with a real token. */
async function mcp(env: Env, token: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await send(env, RESOURCE, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      host: new URL(ORIGIN).host,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const line = (await res.text()).split("\n").find((l) => l.startsWith("data: "))!;
  return (JSON.parse(line.slice(6)) as { result: Record<string, unknown> }).result;
}

const bearer = (token: string, extra: Record<string, string> = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra } });

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/runs", () => {
  it("serves runs written over /mcp to the same token, one user never seeing another's", async () => {
    const env = makeEnv();
    const alex = await signIn(env, 1001);
    const sam = await signIn(env, 1002);
    const started = await mcp(env, alex, "run_start", { title: "Snoozly launch page", repo: "snoozly/web" });
    const { id } = (started.structuredContent as { run: Run }).run;
    await mcp(env, alex, "run_update", { id, event: { kind: "progress", text: "first" } });
    await mcp(env, alex, "run_update", { id, event: { kind: "progress", text: "second" } });

    const res = await send(env, `${ORIGIN}/api/runs?status=&open_only=true&repo=snoozly%2Fweb&limit=10`, bearer(alex));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(((await res.json()) as { runs: Run[] }).runs.map((r) => r.id)).toEqual([id]);

    const one = await send(env, `${ORIGIN}/api/runs/${id}`, bearer(alex));
    const body = (await one.json()) as { run: Run; events: { text: string }[] };
    expect(body.run.id).toBe(id);
    expect(body.events.map((e) => e.text)).toEqual(["first", "second"]);

    expect(await (await send(env, `${ORIGIN}/api/runs`, bearer(sam))).json()).toEqual({ runs: [] });
    const theirs = await send(env, `${ORIGIN}/api/runs/${id}`, bearer(sam));
    expect(theirs.status).toBe(404);
    expect(await theirs.json()).toMatchObject({ error: "not_found", message: expect.any(String) });
  });

  it("accepts the token a client gets without sending a resource parameter", async () => {
    const env = makeEnv();
    const token = await signIn(env, 1001, null);
    expect((await send(env, `${ORIGIN}/api/runs`, bearer(token))).status).toBe(200);
  });

  it("challenges a missing, malformed, unknown or expired token", async () => {
    const env = makeEnv();
    const token = await signIn(env);
    for (const init of [undefined, bearer("nonsense"), bearer("1001:abc:def"), bearer("x".repeat(2000)), { headers: { authorization: "Basic abc" } }]) {
      const res = await send(env, `${ORIGIN}/api/runs`, init);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    }
    vi.useFakeTimers({ now: Date.now() + 9 * 3600 * 1000, toFake: ["Date"] });
    expect((await send(env, `${ORIGIN}/api/runs`, bearer(token))).status).toBe(401);
    vi.useRealTimers();
  });

  it("refuses a token bound to another resource, or presented on another origin", async () => {
    const env = makeEnv();
    const token = await signIn(env);
    expect((await send(env, "https://other.example.com/api/runs", bearer(token))).status).toBe(401);
    // The same stored grant, now served by a deployment whose resource differs.
    const moved = makeEnv({ OAUTH_KV: env.OAUTH_KV, MCP_RESOURCE: "https://other.example.com/mcp" });
    expect((await send(moved, "https://other.example.com/api/runs", bearer(token))).status).toBe(401);
  });

  it("re-checks the allowlist on every request", async () => {
    const env = makeEnv();
    const token = await signIn(env);
    env.ALLOWED_GITHUB_IDS = "1002";
    expect((await send(env, `${ORIGIN}/api/runs`, bearer(token))).status).toBe(403);
  });

  it("allows GET and OPTIONS only", async () => {
    const env = makeEnv();
    const token = await signIn(env);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
      const res = await send(env, `${ORIGIN}/api/runs`, { method, ...bearer(token) });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET, OPTIONS");
    }
  });

  it("sends CORS headers to listed dashboard origins only, never * or credentials", async () => {
    const env = makeEnv();
    const token = await signIn(env);
    const preflight = await send(env, `${ORIGIN}/api/runs`, { method: "OPTIONS", headers: { origin: DASHBOARD } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(DASHBOARD);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toBe("Authorization");
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toBe("GET, OPTIONS");

    const ok = await send(env, `${ORIGIN}/api/runs`, bearer(token, { origin: DASHBOARD }));
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(DASHBOARD);
    expect(ok.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    const denied = await send(env, `${ORIGIN}/api/runs`, { headers: { origin: DASHBOARD } });
    expect(denied.headers.get("Access-Control-Allow-Origin")).toBe(DASHBOARD);

    for (const [e, origin] of [[env, "https://evil.example.com"], [makeEnv({ DASHBOARD_ORIGINS: undefined }), DASHBOARD]] as const) {
      for (const method of ["GET", "OPTIONS"]) {
        const res = await send(e, `${ORIGIN}/api/runs`, { method, headers: { origin } });
        expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
      }
    }
  });

  it("answers 400 for a bad query, 404 for an unknown path and 503 without the database", async () => {
    const env = makeEnv();
    const token = await signIn(env);
    for (const query of ["status=paused", "limit=0", "limit=201", "limit=ten", "open_only=yes"]) {
      expect((await send(env, `${ORIGIN}/api/runs?${query}`, bearer(token))).status, query).toBe(400);
    }
    expect((await send(env, `${ORIGIN}/api/other`, bearer(token))).status).toBe(404);
    expect((await send(env, `${ORIGIN}/api/runs/run_missing`, bearer(token))).status).toBe(404);
    env.RUNS_DB = undefined;
    expect((await send(env, `${ORIGIN}/api/runs`, bearer(token))).status).toBe(503);
    const tool = await mcp(env, token, "run_list", {});
    expect(tool.isError).toBe(true);
    expect(JSON.stringify(tool.content)).toContain("NOT_CONFIGURED");
  });

  it("answers JSON while the server is not configured", async () => {
    const res = await send(makeEnv({ MEMORY_REPO: "" }), `${ORIGIN}/api/runs`);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: "server_not_configured" });
  });
});

describe("DASHBOARD_ORIGINS", () => {
  const load = (value: string) => loadConfig({ ...(makeEnv() as object), DASHBOARD_ORIGINS: value });

  it("takes exact https origins", () => {
    const result = load(`${DASHBOARD}, https://b.example.com:8443`);
    expect(result.ok && result.config.dashboardOrigins).toEqual([DASHBOARD, "https://b.example.com:8443"]);
  });

  it.each(["*", "https://*.example.com", "http://dashboard.example.com", `${DASHBOARD}/`, `${DASHBOARD}/app`, "dashboard.example.com", "null", "https://a.example.com:443"])(
    "refuses %s",
    (value) => {
      expect(load(value).ok).toBe(false);
    },
  );
});
