import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { AuthorizationError } from "@cloudflare/workers-oauth-provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ToolContext } from "../src/core/types.ts";

// Synthetic values only.
const CLIENT_SECRET = "synthetic-github-client-secret-9f8e7d";
const STORAGE_TOKEN = "github_pat_synthetic_storage_token_0001";
const GITHUB_ACCESS_TOKEN = "gho_SyntheticUserToken000000000000000";
const RESOURCE = "https://mcp-commonplace.example.workers.dev/mcp";
const ORIGIN = "https://mcp-commonplace.example.workers.dev";

const toolCalls: ToolContext[] = [];
const storesBuilt: unknown[] = [];

vi.mock("../src/core/tools.ts", () => ({
  TOOLS: [
    {
      name: "whoami",
      title: "Who am I",
      description: "Echo the actor.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      handler: async (ctx: ToolContext) => {
        toolCalls.push(ctx);
        return { text: `${ctx.actor.user}/${ctx.actor.client}` };
      },
    },
  ],
}));

vi.mock("../src/store/github.ts", () => ({
  GitHubStore: class {
    constructor(opts: unknown) {
      storesBuilt.push(opts);
    }
  },
}));

const { authHandler } = await import("../src/worker/auth.ts");
const { apiHandler, default: worker } = await import("../src/worker/index.ts");

const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

function authRequest(redirectUri = CLAUDE_CALLBACK): AuthRequest {
  return {
    responseType: "code",
    clientId: "dcr-client-1",
    redirectUri,
    scope: ["memory"],
    state: "client-state",
    codeChallenge: "challenge",
    codeChallengeMethod: "S256",
    resource: RESOURCE,
    issuer: ORIGIN,
  };
}

function fakeProvider(opts: { request?: AuthRequest; clientName?: string; label?: string } = {}) {
  const req = opts.request ?? authRequest();
  return {
    parseAuthRequest: vi.fn(async () => req),
    describeConsent: vi.fn(async (r: AuthRequest) => ({
      clientId: r.clientId,
      clientName: opts.clientName ?? "Claude",
      redirectUri: r.redirectUri,
      redirectHost: new URL(r.redirectUri).hostname,
      redirectIsLoopback: ["localhost", "127.0.0.1"].includes(new URL(r.redirectUri).hostname),
      scope: r.scope,
    })),
    beginConsent: vi.fn(async () => ({
      handle: "consent-handle-1",
      headers: new Headers({
        "Set-Cookie": "__Host-oauth-consent-abc=1; Secure; HttpOnly; Path=/; SameSite=Lax",
        "Content-Security-Policy": "frame-ancestors 'none'",
        "X-Frame-Options": "DENY",
      }),
    })),
    approveConsent: vi.fn(async () => ({ request: req, headers: new Headers({ "Set-Cookie": "__Host-oauth-consent-abc=; Max-Age=0" }) })),
    denyConsent: vi.fn(async () => ({
      request: req,
      redirectTo: `${req.redirectUri}?error=access_denied&state=client-state`,
      headers: new Headers({ Location: `${req.redirectUri}?error=access_denied&state=client-state` }),
    })),
    beginUpstream: vi.fn(async () => ({ state: "upstream-state-1", headers: new Headers({ "Set-Cookie": "__Host-oauth-upstream-x=1" }) })),
    finishUpstream: vi.fn(async () => ({
      request: req,
      data: { verifier: "v".repeat(43), label: opts.label ?? "claude-work" },
      headers: new Headers(),
    })),
    completeAuthorization: vi.fn(async () => ({ redirectTo: `${req.redirectUri}?code=issued-code&state=client-state` })),
  };
}

type FakeProvider = ReturnType<typeof fakeProvider>;

function makeEnv(provider: FakeProvider, overrides: Record<string, string | undefined> = {}): Env {
  return {
    MCP_RESOURCE: RESOURCE,
    ALLOWED_GITHUB_IDS: "1001,1002",
    MEMORY_REPO: "alice/memory",
    GITHUB_CLIENT_ID: "Iv1.synthetic",
    GITHUB_CLIENT_SECRET: CLIENT_SECRET,
    MEMORY_GITHUB_TOKEN: STORAGE_TOKEN,
    OAUTH_PROVIDER: provider,
    ...overrides,
  } as unknown as Env;
}

/** Stub GitHub: token exchange then GET /user. */
function stubGitHub(user: { id: number; login: string } | null, token: Response | (() => never) = Response.json({ access_token: GITHUB_ACCESS_TOKEN })) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.startsWith("https://github.com/login/oauth/access_token")) {
      if (typeof token === "function") token();
      return token as Response;
    }
    if (u === "https://api.github.com/user") return Response.json(user);
    return new Response("unexpected", { status: 500 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

const get = (path: string) => new Request(`${ORIGIN}${path}`);
const post = (path: string, form: Record<string, string>) =>
  new Request(`${ORIGIN}${path}`, { method: "POST", body: new URLSearchParams(form) });

async function sha256url(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return btoa(String.fromCharCode(...d)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET / and unknown paths", () => {
  it("serves a landing page with a link to the repo", async () => {
    const res = await authHandler.fetch(get("/"), makeEnv(fakeProvider()));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("https://github.com/boscofoulsham/mcp-commonplace");
    expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  });

  it("answers 404 elsewhere", async () => {
    expect((await authHandler.fetch(get("/admin"), makeEnv(fakeProvider()))).status).toBe(404);
  });
});

describe("GET /authorize", () => {
  it("shows a consent page with escaped values, label field and safe headers", async () => {
    const provider = fakeProvider({ clientName: "<img src=x onerror=alert(1)>" });
    const res = await authHandler.fetch(get("/authorize?client_id=x"), makeEnv(provider));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("<img");
    expect(html).toContain("&#60;img src=x onerror=alert(1)&#62;");
    expect(html).toContain("<strong>claude.ai</strong>");
    expect(html).toMatch(/name="label"[^>]*pattern="\[a-z0-9-\]\{1,32\}"[^>]*maxlength="32"/);
    expect(html).toContain('value="consent-handle-1"');
    expect(html).not.toMatch(/<script|<link|src="http/i);

    const csp = res.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/form-action 'self' https:\/\/github\.com https:\/\/claude\.ai;/);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("Set-Cookie")).toContain("__Host-oauth-consent-abc");
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  });

  it("escapes a malicious label suggestion and handle too", async () => {
    const provider = fakeProvider({ clientName: '"><script>alert(1)</script>' });
    provider.beginConsent.mockResolvedValueOnce({ handle: '"><b>x', headers: new Headers() });
    const html = await (await authHandler.fetch(get("/authorize"), makeEnv(provider))).text();
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('"><b>');
  });

  it("refuses a disallowed redirect host before consent, without redirecting", async () => {
    const provider = fakeProvider({ request: authRequest("https://evil.example/callback") });
    const res = await authHandler.fetch(get("/authorize"), makeEnv(provider));
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
    expect(await res.text()).not.toContain("evil.example");
    expect(provider.describeConsent).not.toHaveBeenCalled();
    expect(provider.beginConsent).not.toHaveBeenCalled();
  });

  it("allows Claude Code's loopback callback and warns about it", async () => {
    const provider = fakeProvider({ request: authRequest("http://localhost:3118/callback") });
    const res = await authHandler.fetch(get("/authorize"), makeEnv(provider));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("an app on your computer");
    expect(res.headers.get("Content-Security-Policy")).toContain("http://localhost:3118");
  });

  it("does not redirect library errors to a host outside the allowlist", async () => {
    const provider = fakeProvider();
    provider.parseAuthRequest.mockRejectedValueOnce(
      new AuthorizationError("invalid_scope", { description: "bad", redirectUri: "https://evil.example/cb", state: "s" }),
    );
    const res = await authHandler.fetch(get("/authorize"), makeEnv(provider));
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
  });

  it("refuses to serve when not configured", async () => {
    const provider = fakeProvider();
    const res = await authHandler.fetch(get("/authorize"), makeEnv(provider, { ALLOWED_GITHUB_IDS: "" }));
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("not configured");
    expect(provider.parseAuthRequest).not.toHaveBeenCalled();
  });

  it("refuses to serve with wrangler.toml placeholders", async () => {
    const env = makeEnv(fakeProvider(), { ALLOWED_GITHUB_IDS: "<your-numeric-github-id>" });
    expect((await authHandler.fetch(get("/authorize"), env)).status).toBe(500);
  });
});

describe("POST /authorize", () => {
  it("on Allow, carries the normalised label and a PKCE S256 verifier to GitHub", async () => {
    const provider = fakeProvider();
    const res = await authHandler.fetch(
      post("/authorize", { handle: "consent-handle-1", decision: "approve", label: "Claude Work" }),
      makeEnv(provider),
    );
    expect(res.status).toBe(302);
    expect(provider.approveConsent).toHaveBeenCalledWith(expect.any(Request), "consent-handle-1", { scope: ["memory"] });
    const [, options] = provider.beginUpstream.mock.calls[0] as unknown as [AuthRequest, { data: { verifier: string; label: string } }];
    expect(options.data.label).toBe("claude-work");
    expect(options.data.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const loc = new URL(res.headers.get("Location")!);
    expect(loc.origin + loc.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(loc.searchParams.get("client_id")).toBe("Iv1.synthetic");
    expect(loc.searchParams.get("scope")).toBe("read:user");
    expect(loc.searchParams.get("state")).toBe("upstream-state-1");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
    expect(loc.searchParams.get("code_challenge")).toBe(await sha256url(options.data.verifier));
    expect(res.headers.get("Location")).not.toContain(options.data.verifier);
    expect(res.headers.get("Set-Cookie")).toContain("__Host-oauth-upstream-x");
  });

  it("falls back to the default label for junk input", async () => {
    const provider = fakeProvider();
    await authHandler.fetch(post("/authorize", { handle: "h", decision: "approve", label: "!!!" }), makeEnv(provider));
    const [, options] = provider.beginUpstream.mock.calls[0] as unknown as [AuthRequest, { data: { label: string } }];
    expect(options.data.label).toBe("client");
  });

  it("on Deny, redirects to the client with access_denied and never reaches GitHub", async () => {
    const provider = fakeProvider();
    const res = await authHandler.fetch(post("/authorize", { handle: "consent-handle-1", decision: "deny" }), makeEnv(provider));
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`${CLAUDE_CALLBACK}?error=access_denied&state=client-state`);
    expect(provider.denyConsent).toHaveBeenCalledOnce();
    expect(provider.approveConsent).not.toHaveBeenCalled();
    expect(provider.beginUpstream).not.toHaveBeenCalled();
  });

  it("renders an error for an expired or forged handle", async () => {
    const provider = fakeProvider();
    provider.approveConsent.mockRejectedValueOnce(new AuthorizationError("access_denied", { description: "expired" }));
    const res = await authHandler.fetch(post("/authorize", { handle: "old", decision: "approve" }), makeEnv(provider));
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
    expect(provider.beginUpstream).not.toHaveBeenCalled();
  });

  it("rejects a post with no handle", async () => {
    const res = await authHandler.fetch(post("/authorize", { decision: "approve" }), makeEnv(fakeProvider()));
    expect(res.status).toBe(400);
  });
});

describe("GET /callback", () => {
  it("completes authorisation for an allowlisted user with the label and no token in props", async () => {
    const provider = fakeProvider();
    const calls = stubGitHub({ id: 1001, login: "alice" });
    const res = await authHandler.fetch(get("/callback?code=gh-code&state=upstream-state-1"), makeEnv(provider));

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`${CLAUDE_CALLBACK}?code=issued-code&state=client-state`);
    expect(provider.completeAuthorization).toHaveBeenCalledOnce();
    const [arg] = provider.completeAuthorization.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(arg.props).toEqual({ githubId: "1001", login: "alice", client: "claude-work" });
    expect(arg.userId).toBe("1001");
    expect(arg.scope).toEqual(["memory"]);
    expect(JSON.stringify(arg)).not.toContain(GITHUB_ACCESS_TOKEN);
    expect(JSON.stringify(arg)).not.toContain(CLIENT_SECRET);

    // Token exchange sends the PKCE verifier; both GitHub calls have a timeout signal.
    expect(calls).toHaveLength(2);
    const body = JSON.parse(String(calls[0]!.init!.body));
    expect(body).toMatchObject({ code: "gh-code", code_verifier: "v".repeat(43), redirect_uri: `${ORIGIN}/callback` });
    expect(calls[0]!.init!.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1]!.init!.signal).toBeInstanceOf(AbortSignal);
    expect((calls[1]!.init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${GITHUB_ACCESS_TOKEN}`);
  });

  it("refuses a user who is not on the allowlist before completeAuthorization", async () => {
    const provider = fakeProvider();
    stubGitHub({ id: 999, login: "mallory" });
    const res = await authHandler.fetch(get("/callback?code=gh-code&state=s"), makeEnv(provider));
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("Location")!);
    expect(loc.origin + loc.pathname).toBe(CLAUDE_CALLBACK);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(provider.completeAuthorization).not.toHaveBeenCalled();
  });

  it("does not let a matching login stand in for a numeric id", async () => {
    const provider = fakeProvider();
    stubGitHub({ id: 5555, login: "1001" });
    await authHandler.fetch(get("/callback?code=gh-code&state=s"), makeEnv(provider));
    expect(provider.completeAuthorization).not.toHaveBeenCalled();
  });

  for (const [name, token] of [
    ["an HTTP error", new Response("boom " + CLIENT_SECRET, { status: 500 })],
    ["a GitHub error body", Response.json({ error: "bad_verification_code", error_description: "The code passed is incorrect." })],
    ["invalid JSON", new Response("<html>", { status: 200 })],
    [
      "a network failure",
      () => {
        throw new TypeError(`connect failed ${CLIENT_SECRET}`);
      },
    ],
  ] as const) {
    it(`answers 502 without leaking anything when the token exchange fails with ${name}`, async () => {
      const provider = fakeProvider();
      stubGitHub({ id: 1001, login: "alice" }, token as Response | (() => never));
      const res = await authHandler.fetch(get("/callback?code=gh-code&state=s"), makeEnv(provider));
      expect(res.status).toBe(502);
      const text = await res.text();
      for (const secret of [CLIENT_SECRET, "Iv1.synthetic", "gh-code", "bad_verification_code", STORAGE_TOKEN]) {
        expect(text).not.toContain(secret);
        expect([...res.headers.values()].join(" ")).not.toContain(secret);
      }
      const logged = (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join(" ");
      expect(logged).not.toContain(CLIENT_SECRET);
      expect(provider.completeAuthorization).not.toHaveBeenCalled();
    });
  }

  it("answers 502 when the user lookup returns junk", async () => {
    const provider = fakeProvider();
    stubGitHub({ id: "1001" as unknown as number, login: "alice" });
    const res = await authHandler.fetch(get("/callback?code=gh-code&state=s"), makeEnv(provider));
    expect(res.status).toBe(502);
    expect(provider.completeAuthorization).not.toHaveBeenCalled();
  });

  it("passes a GitHub-side refusal back to the client as access_denied", async () => {
    const provider = fakeProvider();
    const calls = stubGitHub({ id: 1001, login: "alice" });
    const res = await authHandler.fetch(get("/callback?error=access_denied&state=s"), makeEnv(provider));
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("Location")!).searchParams.get("error")).toBe("access_denied");
    expect(calls).toHaveLength(0);
  });

  it("renders an error for a replayed or foreign state", async () => {
    const provider = fakeProvider();
    provider.finishUpstream.mockRejectedValueOnce(new AuthorizationError("access_denied", { description: "used" }));
    const calls = stubGitHub({ id: 1001, login: "alice" });
    const res = await authHandler.fetch(get("/callback?code=c&state=old"), makeEnv(provider));
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("rejects a tampered label in the upstream data", async () => {
    const provider = fakeProvider({ label: "Bad Label\n" });
    stubGitHub({ id: 1001, login: "alice" });
    const res = await authHandler.fetch(get("/callback?code=c&state=s"), makeEnv(provider));
    expect(res.status).toBe(400);
    expect(provider.completeAuthorization).not.toHaveBeenCalled();
  });
});

describe("apiHandler (/mcp)", () => {
  function execCtx(props: Record<string, unknown>, scope = ["memory"]): ExecutionContext {
    return {
      props,
      auth: { token: "opaque-access-token", audience: RESOURCE, scope, clientId: "dcr-client-1" },
      waitUntil() {},
      passThroughOnException() {},
    } as unknown as ExecutionContext;
  }

  function mcpCall(): Request {
    return new Request(RESOURCE, {
      method: "POST",
      headers: {
        host: "mcp-commonplace.example.workers.dev",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    });
  }

  it("refuses a token whose githubId was removed from the allowlist", async () => {
    storesBuilt.length = 0;
    toolCalls.length = 0;
    const env = makeEnv(fakeProvider(), { ALLOWED_GITHUB_IDS: "1002" });
    const res = await apiHandler.fetch(mcpCall(), env, execCtx({ githubId: "1001", login: "alice", client: "claude-work" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "forbidden" });
    expect(toolCalls).toHaveLength(0);
    expect(storesBuilt).toHaveLength(0);
  });

  it("refuses malformed props", async () => {
    const res = await apiHandler.fetch(mcpCall(), makeEnv(fakeProvider()), execCtx({ login: "alice" }));
    expect(res.status).toBe(403);
  });

  it("asks for the memory scope when a token lacks it", async () => {
    const res = await apiHandler.fetch(mcpCall(), makeEnv(fakeProvider()), execCtx({ githubId: "1001", login: "alice", client: "x" }, []));
    expect(res.status).toBe(403);
    expect(res.headers.get("WWW-Authenticate")).toContain("insufficient_scope");
  });

  it("fails closed when the request carries no verified token info (security review)", async () => {
    toolCalls.length = 0;
    const ctx = { props: { githubId: "1001", login: "alice", client: "x" }, waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const res = await apiHandler.fetch(mcpCall(), makeEnv(fakeProvider()), ctx);
    expect(res.status).toBe(403);
    expect(toolCalls).toHaveLength(0);
  });

  it("runs tools with each request's own actor, never another's", async () => {
    toolCalls.length = 0;
    const env = makeEnv(fakeProvider());
    const [a, b] = await Promise.all([
      apiHandler.fetch(mcpCall(), env, execCtx({ githubId: "1001", login: "alice", client: "claude-work" })),
      apiHandler.fetch(mcpCall(), env, execCtx({ githubId: "1002", login: "bob", client: "grok" })),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await a.text()).toContain("alice/claude-work");
    expect(await b.text()).toContain("bob/grok");
    expect(toolCalls.map((c) => `${c.actor.user}/${c.actor.client}`).sort()).toEqual(["alice/claude-work", "bob/grok"]);
    // One shared store for the one shared repo, built from config with the storage token.
    expect(toolCalls[0]!.store).toBe(toolCalls[1]!.store);
    expect(storesBuilt.at(-1)).toMatchObject({ owner: "alice", repo: "memory", branch: "main", token: STORAGE_TOKEN });
  });

  describe("with MCP_RATE_LIMITER", () => {
    function withLimiter(success: boolean) {
      const limit = vi.fn(async (_options: RateLimitOptions): Promise<RateLimitOutcome> => ({ success }));
      const env = makeEnv(fakeProvider()) as unknown as Record<string, unknown>;
      env.MCP_RATE_LIMITER = { limit };
      return { env: env as unknown as Env, limit };
    }

    it("keys by the verified GitHub id and serves under the limit", async () => {
      const { env, limit } = withLimiter(true);
      const res = await apiHandler.fetch(mcpCall(), env, execCtx({ githubId: "1001", login: "alice", client: "claude-work" }));
      expect(res.status).toBe(200);
      expect(limit).toHaveBeenCalledWith({ key: "1001" });
    });

    it("answers 429 with Retry-After over the limit, before any tool or store runs", async () => {
      toolCalls.length = 0;
      storesBuilt.length = 0;
      const { env } = withLimiter(false);
      const res = await apiHandler.fetch(mcpCall(), env, execCtx({ githubId: "1001", login: "alice", client: "claude-work" }));
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("60");
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ error: "rate_limited" });
      expect(text).not.toContain("alice");
      expect(toolCalls).toHaveLength(0);
      expect(storesBuilt).toHaveLength(0);
    });

    it("is not consulted for requests the allowlist refuses", async () => {
      const { env, limit } = withLimiter(false);
      (env as unknown as Record<string, unknown>).ALLOWED_GITHUB_IDS = "1002";
      const res = await apiHandler.fetch(mcpCall(), env, execCtx({ githubId: "1001", login: "alice", client: "x" }));
      expect(res.status).toBe(403);
      expect(limit).not.toHaveBeenCalled();
    });
  });

  it("answers 500 JSON when the server is not configured", async () => {
    const res = await apiHandler.fetch(
      mcpCall(),
      makeEnv(fakeProvider(), { MEMORY_REPO: "<owner>/<private-memory-repo>" }),
      execCtx({ githubId: "1001", login: "alice", client: "x" }),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: "server_not_configured" });
  });
});

describe("default export (real OAuthProvider)", () => {
  const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const envFor = (overrides: Record<string, string | undefined> = {}) => {
    const env = makeEnv(fakeProvider(), overrides) as unknown as Record<string, unknown>;
    delete env.OAUTH_PROVIDER; // the provider injects its own helpers
    return env as unknown as Env;
  };

  it("publishes protected resource metadata for the configured resource", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`), envFor(), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ resource: RESOURCE, scopes_supported: ["memory"] });
  });

  it("publishes authorisation server metadata with DCR, S256 and no CIMD", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), envFor(), ctx);
    const meta = (await res.json()) as Record<string, unknown>;
    expect(meta).toMatchObject({
      authorization_endpoint: `${ORIGIN}/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      scopes_supported: ["memory"],
      code_challenge_methods_supported: ["S256"],
    });
    expect(meta.client_id_metadata_document_supported).not.toBe(true);
  });

  it("challenges an unauthenticated MCP request with 401 and resource metadata", async () => {
    const res = await worker.fetch(new Request(RESOURCE, { method: "POST" }), envFor(), ctx);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  describe("with AUTH_RATE_LIMITER", () => {
    function withLimiter(success: boolean) {
      const limit = vi.fn(async (_options: RateLimitOptions): Promise<RateLimitOutcome> => ({ success }));
      const env = envFor() as unknown as Record<string, unknown>;
      env.AUTH_RATE_LIMITER = { limit };
      return { env: env as unknown as Env, limit };
    }
    const fromIp = (path: string, init: RequestInit = {}) =>
      new Request(`${ORIGIN}${path}`, { ...init, headers: { "CF-Connecting-IP": "203.0.113.7" } });

    it("covers every endpoint the metadata advertises", async () => {
      const { AUTH_PATHS } = await import("../src/worker/rate-limit.ts");
      const res = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), envFor(), ctx);
      const meta = (await res.json()) as Record<string, string>;
      for (const key of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
        expect(AUTH_PATHS.has(new URL(meta[key]!).pathname), key).toBe(true);
      }
      expect(AUTH_PATHS.has("/callback")).toBe(true);
    });

    it("refuses registration over the limit with 429 before the provider touches KV", async () => {
      const { env, limit } = withLimiter(false);
      const res = await worker.fetch(
        fromIp("/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: [CLAUDE_CALLBACK] }) }),
        env,
        ctx,
      );
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("60");
      expect(await res.json()).toMatchObject({ error: "too_many_requests" });
      expect(limit).toHaveBeenCalledWith({ key: "203.0.113.7" });
    });

    it("refuses the consent page over the limit with an HTML 429", async () => {
      const { env } = withLimiter(false);
      const res = await worker.fetch(fromIp("/authorize?client_id=x"), env, ctx);
      expect(res.status).toBe(429);
      expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    });

    it("leaves discovery, the landing page and /mcp alone", async () => {
      const { env, limit } = withLimiter(false);
      expect((await worker.fetch(fromIp("/.well-known/oauth-authorization-server"), env, ctx)).status).toBe(200);
      expect((await worker.fetch(fromIp("/"), env, ctx)).status).toBe(200);
      expect((await worker.fetch(new Request(RESOURCE, { method: "POST" }), env, ctx)).status).toBe(401);
      expect(limit).not.toHaveBeenCalled();
    });

    it("passes requests under the limit on to the provider unchanged", async () => {
      const { env, limit } = withLimiter(true);
      const res = await worker.fetch(fromIp("/oauth/token", { method: "POST" }), env, ctx);
      expect(limit).toHaveBeenCalledOnce();
      // The provider's own answer to a body-less token request, as without the binding.
      expect(res.status).toBe(400);
      expect(res.headers.get("Retry-After")).toBeNull();
    });
  });

  it("refuses to serve anything but the landing page while misconfigured", async () => {
    const env = envFor({ MCP_RESOURCE: "https://mcp-commonplace.<your-subdomain>.workers.dev/mcp" });
    const mcp = await worker.fetch(new Request(RESOURCE, { method: "POST" }), env, ctx);
    expect(mcp.status).toBe(500);
    expect(await mcp.json()).toMatchObject({ error: "server_not_configured" });
    const page = await worker.fetch(new Request(`${ORIGIN}/authorize`), env, ctx);
    expect(page.status).toBe(500);
    expect(await page.text()).toContain("not configured");
    expect((await worker.fetch(new Request(`${ORIGIN}/`), env, ctx)).status).toBe(200);
  });
});
