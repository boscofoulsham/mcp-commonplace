import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_PATHS, clientKey, limitAuthRequest, mcpTooManyRequests, RETRY_AFTER_SECONDS, underLimit } from "../src/worker/rate-limit.ts";

const ORIGIN = "https://mcp-commonplace.example.workers.dev";
// Documentation ranges only (RFC 5737, RFC 3849).
const IP4 = "203.0.113.7";

function limiter(success: boolean) {
  return { limit: vi.fn(async (_options: RateLimitOptions): Promise<RateLimitOutcome> => ({ success })) };
}

function brokenLimiter() {
  return {
    limit: vi.fn(async (): Promise<RateLimitOutcome> => {
      throw new Error(`limiter down for ${IP4}`);
    }),
  };
}

const req = (path: string, init: RequestInit & { ip?: string | null } = {}) => {
  const { ip = IP4, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (ip !== null) headers.set("CF-Connecting-IP", ip);
  return new Request(`${ORIGIN}${path}`, { ...rest, headers });
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("clientKey", () => {
  it("keeps IPv4 addresses whole", () => {
    expect(clientKey(IP4)).toBe(IP4);
    expect(clientKey(` ${IP4} `)).toBe(IP4);
  });

  it("groups IPv6 addresses by their /64", () => {
    const a = clientKey("2001:db8:0:1:aaaa:bbbb:cccc:dddd");
    expect(a).toBe("2001:db8:0:1::/64");
    expect(clientKey("2001:0DB8:0000:0001::1")).toBe(a);
    expect(clientKey("2001:db8:0:1::ffff")).toBe(a);
    expect(clientKey("2001:db8:0:2::1")).not.toBe(a);
    expect(clientKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(clientKey("::1")).toBe("0:0:0:0::/64");
    expect(clientKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });

  it("keeps unparseable or dotted IPv6 forms whole rather than guessing", () => {
    expect(clientKey("::ffff:203.0.113.7")).toBe("::ffff:203.0.113.7");
    expect(clientKey("1::2::3")).toBe("1::2::3");
    expect(clientKey("1:2:3:4:5:6:7:8:9")).toBe("1:2:3:4:5:6:7:8:9");
    expect(clientKey("2001:db8:zz::1")).toBe("2001:db8:zz::1");
  });

  it("uses one shared key when there is no address", () => {
    expect(clientKey(null)).toBe("unknown");
    expect(clientKey(undefined)).toBe("unknown");
    expect(clientKey("  ")).toBe("unknown");
  });
});

describe("underLimit", () => {
  it("allows everything without a binding", async () => {
    expect(await underLimit(undefined, "k", "X")).toBe(true);
  });

  it("passes the key and returns the binding's decision", async () => {
    const ok = limiter(true);
    expect(await underLimit(ok, "1001", "X")).toBe(true);
    expect(ok.limit).toHaveBeenCalledWith({ key: "1001" });
    expect(await underLimit(limiter(false), "1001", "X")).toBe(false);
  });

  it("fails open when the binding throws, and logs only the error kind", async () => {
    expect(await underLimit(brokenLimiter(), "1001", "AUTH_RATE_LIMITER")).toBe(true);
    const logged = (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join(" ");
    expect(logged).toContain("AUTH_RATE_LIMITER");
    expect(logged).not.toContain(IP4);
    expect(logged).not.toContain("1001");
  });
});

describe("limitAuthRequest", () => {
  it("does nothing without the binding", async () => {
    expect(await limitAuthRequest(req("/oauth/register", { method: "POST" }), undefined)).toBeNull();
  });

  it("covers exactly the auth endpoints", () => {
    expect([...AUTH_PATHS].sort()).toEqual(["/authorize", "/callback", "/oauth/register", "/oauth/token"]);
  });

  it("checks auth endpoints by client IP and lets them through under the limit", async () => {
    const ok = limiter(true);
    for (const path of AUTH_PATHS) expect(await limitAuthRequest(req(path), ok)).toBeNull();
    expect(ok.limit).toHaveBeenCalledTimes(AUTH_PATHS.size);
    expect(ok.limit.mock.calls.map(([o]) => o.key)).toEqual(Array(AUTH_PATHS.size).fill(IP4));
  });

  it("ignores other paths, query strings aside, and CORS preflights", async () => {
    const no = limiter(false);
    for (const path of ["/", "/mcp", "/.well-known/oauth-authorization-server", "/oauth/token/", "/authorize/x"]) {
      expect(await limitAuthRequest(req(path), no), path).toBeNull();
    }
    expect(await limitAuthRequest(req("/oauth/token", { method: "OPTIONS" }), no)).toBeNull();
    expect(no.limit).not.toHaveBeenCalled();
    expect(await limitAuthRequest(req("/authorize?client_id=x"), no)).not.toBeNull();
  });

  it("answers OAuth clients with a JSON 429 and Retry-After, revealing nothing about the caller", async () => {
    const res = (await limitAuthRequest(req("/oauth/token", { method: "POST" }), limiter(false)))!;
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe(String(RETRY_AFTER_SECONDS));
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: "too_many_requests" });
    expect(text).not.toContain(IP4);
    const logged = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join(" ");
    expect(logged).not.toContain(IP4);
  });

  it("answers browsers on /authorize and /callback with an error page", async () => {
    for (const path of ["/authorize", "/callback?code=c&state=s"]) {
      const res = (await limitAuthRequest(req(path), limiter(false)))!;
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe(String(RETRY_AFTER_SECONDS));
      expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
      const html = await res.text();
      expect(html).toContain("Too many requests");
      expect(html).not.toContain(IP4);
    }
  });

  it("keys requests without CF-Connecting-IP together", async () => {
    const ok = limiter(true);
    await limitAuthRequest(req("/oauth/register", { method: "POST", ip: null }), ok);
    expect(ok.limit).toHaveBeenCalledWith({ key: "unknown" });
  });

  it("lets the request through when the binding fails", async () => {
    expect(await limitAuthRequest(req("/oauth/register", { method: "POST" }), brokenLimiter())).toBeNull();
  });
});

describe("mcpTooManyRequests", () => {
  it("is JSON 429 with Retry-After", async () => {
    const res = mcpTooManyRequests();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe(String(RETRY_AFTER_SECONDS));
    expect(await res.json()).toMatchObject({ error: "rate_limited" });
  });
});
