// Optional rate limiting with the Workers Rate Limiting binding (`[[ratelimits]]` in wrangler.toml).
// Unlike a WAF rule it works on workers.dev addresses, which have no zone to attach rules to.
//
// Decisions:
// - Both limiters are optional. Without a binding nothing here runs, so the Worker behaves as before.
// - AUTH_RATE_LIMITER covers the routes a stranger can reach without a token: /authorize, /callback,
//   /oauth/token and /oauth/register. It is keyed by client IP (CF-Connecting-IP, set by Cloudflare's
//   edge), and IPv6 addresses by their /64, because one host usually holds a whole /64.
// - MCP_RATE_LIMITER covers /mcp per GitHub user. It runs only after the token, allowlist and scope
//   checks, so its key is a verified user id that a caller cannot choose.
// - The binding counts per Cloudflare location and is eventually consistent, so limits are approximate.
//   That is enough to blunt floods; it is not a quota. A failing binding fails open: refusing every
//   sign-in because of a limiter outage would lock the owner out.
// - The binding does not say when a window ends, so Retry-After is the longest period it supports.
// - Nothing about the caller (IP, user, token) is logged or echoed in the response.
import { errorResponse } from "./consent-page.ts";

/** Routes limited by AUTH_RATE_LIMITER. Keep in step with the endpoints in createProvider (index.ts). */
export const AUTH_PATHS: ReadonlySet<string> = new Set(["/authorize", "/callback", "/oauth/token", "/oauth/register"]);

/** The binding's longest period, in seconds (it accepts 10 or 60). */
export const RETRY_AFTER_SECONDS = 60;

const MESSAGE = "Too many requests. Wait a minute and try again.";

/** Rate limit key for a client IP: IPv4 as is, IPv6 as its /64 prefix, "unknown" without an address. */
export function clientKey(ip: string | null | undefined): string {
  const value = (ip ?? "").trim().toLowerCase();
  if (value === "") return "unknown";
  if (!value.includes(":")) return value;
  return ipv6Prefix64(value) ?? value;
}

/** First four groups of an IPv6 address, e.g. "2001:db8:0:1::/64"; undefined if it does not parse. */
function ipv6Prefix64(ip: string): string | undefined {
  const addr = ip.split("%")[0] ?? "";
  // IPv4-mapped and other dotted forms are rare at the edge; keep them whole.
  if (addr.includes(".")) return undefined;
  const halves = addr.split("::");
  if (halves.length > 2) return undefined;
  const [first = "", second = ""] = halves;
  const head = first === "" ? [] : first.split(":");
  const tail = second === "" ? [] : second.split(":");
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

/** True if the request may proceed: no limiter, under the limit, or the limiter failed (fail open). */
export async function underLimit(limiter: RateLimit | undefined, key: string, binding: string): Promise<boolean> {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success;
  } catch (err) {
    console.error(`${binding} failed, request allowed: ${err instanceof Error ? err.name : typeof err}`);
    return true;
  }
}

function retryHeaders(): Headers {
  return new Headers({ "Retry-After": String(RETRY_AFTER_SECONDS), "Cache-Control": "no-store" });
}

/** 429 for OAuth clients (token, registration): an OAuth-style JSON error. */
function oauthTooManyRequests(): Response {
  return Response.json({ error: "too_many_requests", error_description: MESSAGE }, { status: 429, headers: retryHeaders() });
}

/** 429 for /mcp, in the same JSON shape as the handler's other errors. */
export function mcpTooManyRequests(): Response {
  return Response.json({ error: "rate_limited", message: MESSAGE }, { status: 429, headers: retryHeaders() });
}

/**
 * Checks an incoming request against AUTH_RATE_LIMITER. Returns a 429 response when the caller is over
 * the limit, or null to carry on. Without the binding it returns null at once.
 */
export async function limitAuthRequest(request: Request, limiter: RateLimit | undefined): Promise<Response | null> {
  if (!limiter) return null;
  // CORS preflights are answered by the provider without touching storage; do not spend the budget on them.
  if (request.method === "OPTIONS") return null;
  const path = new URL(request.url).pathname;
  if (!AUTH_PATHS.has(path)) return null;
  if (await underLimit(limiter, clientKey(request.headers.get("CF-Connecting-IP")), "AUTH_RATE_LIMITER")) return null;
  console.warn("rate limited: auth endpoint");
  // Browsers reach /authorize and /callback and get a page; clients reach /oauth/* and get JSON.
  return path.startsWith("/oauth/") ? oauthTooManyRequests() : errorResponse(MESSAGE, 429, retryHeaders());
}
