// The Worker's default handler: landing page, consent, GitHub sign-in and the allowlist gate.
// Flow (library helpers, see @cloudflare/workers-oauth-provider docs/upstream-sign-in.md):
//   GET  /authorize  parseAuthRequest, redirect host check, describeConsent, beginConsent, consent page
//   POST /authorize  approveConsent (or denyConsent), beginUpstream with PKCE S256, 302 to GitHub
//   GET  /callback   finishUpstream, GitHub token exchange, GET /user, allowlist, completeAuthorization
// The GitHub token is used once to identify the user and is never stored.
import {
  AuthorizationError,
  authorizationErrorRedirect,
  CimdFetchError,
  type AuthRequest,
  type ConsentDescription,
  type ResumedUpstream,
} from "@cloudflare/workers-oauth-provider";
import { DEFAULT_CLIENT_LABEL, isAllowed, isRedirectAllowed, isValidClientLabel, normaliseClientLabel } from "./allowlist.ts";
import { loadConfig, NOT_CONFIGURED_MESSAGE, type WorkerConfig } from "./config.ts";
import { errorResponse, htmlResponse, pageHeaders, renderConsentPage, renderLandingPage } from "./consent-page.ts";

/** What the MCP handler sees in ctx.props. Never holds a token. */
export interface Props {
  githubId: string;
  login: string;
  /** Client label chosen on the consent page, e.g. "claude-work". */
  client: string;
}

/** Props from the token, checked for shape. Older or malformed grants are refused. */
export function readProps(raw: unknown): Props | null {
  if (typeof raw !== "object" || raw === null) return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.githubId !== "string" || typeof p.login !== "string") return null;
  const client = isValidClientLabel(p.client) ? p.client : DEFAULT_CLIENT_LABEL;
  return { githubId: p.githubId, login: p.login, client };
}

/** Saved by beginUpstream, returned by finishUpstream; encrypted at rest by the library. */
interface UpstreamData {
  verifier: string;
  label: string;
}

export const SCOPE = "memory";
export const GITHUB_TIMEOUT_MS = 10_000;
const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_USER = "https://api.github.com/user";
const USER_AGENT = "mcp-commonplace";
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

const MSG = {
  redirectRefused:
    "This app asked for access to be sent to an address this server does not allow. Nothing was shared. If you expected this to work, the server owner can add the host to ALLOWED_REDIRECT_HOSTS.",
  badRequest: "This sign-in request is not valid. Start connecting again from your app.",
  expired: "This sign-in page has expired, was already used, or was opened in another browser. Start connecting again from your app.",
  unverifiedClient: "This app could not be verified. Start connecting again from your app.",
  github: "Signing in with GitHub did not work. Wait a moment and start connecting again from your app.",
  unexpected: "The server hit an unexpected error. Try again shortly.",
} as const;

class UpstreamError extends Error {
  constructor(step: string) {
    super(`GitHub ${step} failed`);
    this.name = "UpstreamError";
  }
}

function base64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** PKCE verifier: 32 random bytes, base64url (43 characters). */
function newVerifier(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function redirect(location: string, headers: Headers = new Headers()): Response {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(null, { status: 302, headers });
}

function originOf(uri: string): string | undefined {
  try {
    const url = new URL(uri);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** A label to prefill, from the client's self-reported name; the user can change it. */
export function suggestLabel(d: Pick<ConsentDescription, "clientName" | "redirectIsLoopback">): string {
  const fromName = normaliseClientLabel(d.clientName);
  if (fromName !== "client" && !/^[0-9a-f-]{20,}$/.test(fromName)) return fromName;
  return d.redirectIsLoopback ? "local-app" : "client";
}

async function githubFetch(url: string, init: RequestInit, step: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
  } catch {
    throw new UpstreamError(step);
  }
  if (!res.ok) throw new UpstreamError(step);
  try {
    return await res.json();
  } catch {
    throw new UpstreamError(step);
  }
}

async function exchangeCode(cfg: WorkerConfig, code: string, verifier: string, callbackUrl: string): Promise<string> {
  const body = (await githubFetch(
    GITHUB_TOKEN,
    {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": USER_AGENT },
      body: JSON.stringify({
        client_id: cfg.githubClientId,
        client_secret: cfg.githubClientSecret,
        code,
        redirect_uri: callbackUrl,
        code_verifier: verifier,
      }),
    },
    "token exchange",
  )) as { access_token?: unknown };
  // GitHub reports a bad code as 200 with { error }, so check for the token itself.
  if (typeof body?.access_token !== "string" || body.access_token === "") throw new UpstreamError("token exchange");
  return body.access_token;
}

async function fetchUser(token: string): Promise<{ id: string; login: string }> {
  const body = (await githubFetch(
    GITHUB_USER,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": USER_AGENT,
      },
    },
    "user lookup",
  )) as { id?: unknown; login?: unknown };
  const id = body?.id;
  const login = body?.login;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new UpstreamError("user lookup");
  if (typeof login !== "string" || !GITHUB_LOGIN.test(login)) throw new UpstreamError("user lookup");
  return { id: String(id), login };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

async function getAuthorize(request: Request, env: Env, cfg: WorkerConfig): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  let authReq: AuthRequest;
  try {
    authReq = await oauth.parseAuthRequest(request);
  } catch (err) {
    // The library sets redirectTo only once client and redirect URI are validated. Even then,
    // never send anything to a host outside our own allowlist.
    if (err instanceof AuthorizationError && err.redirectTo && err.redirectUri && isRedirectAllowed(err.redirectUri, cfg.allowedRedirectHosts)) {
      return redirect(err.redirectTo);
    }
    if (err instanceof AuthorizationError) return errorResponse(MSG.badRequest, 400);
    if (err instanceof CimdFetchError) return errorResponse(MSG.unverifiedClient, 400);
    throw err;
  }

  // Redirect host allowlist: refuse here, before consent, and never redirect to the disallowed host.
  if (!isRedirectAllowed(authReq.redirectUri, cfg.allowedRedirectHosts)) {
    return errorResponse(MSG.redirectRefused, 400);
  }

  const d = await oauth.describeConsent(authReq);
  const consent = await oauth.beginConsent(authReq);
  const html = renderConsentPage({
    clientName: d.clientName,
    redirectHost: d.redirectHost,
    handle: consent.handle,
    suggestedLabel: suggestLabel(d),
    ...(d.clientDomain ? { clientDomain: d.clientDomain } : {}),
    redirectIsLoopback: d.redirectIsLoopback,
  });
  // form-action must also allow where the POST redirects: GitHub on Allow, the client on Deny.
  const targets = ["https://github.com", originOf(authReq.redirectUri)].filter((o): o is string => o !== undefined);
  return htmlResponse(html, 200, pageHeaders(consent.headers, targets));
}

async function postAuthorize(request: Request, env: Env, cfg: WorkerConfig, url: URL): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return errorResponse(MSG.badRequest, 400);
  }
  const handle = form.get("handle");
  if (typeof handle !== "string" || handle === "") return errorResponse(MSG.expired, 400);

  try {
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      if (!isRedirectAllowed(denied.request.redirectUri, cfg.allowedRedirectHosts)) {
        return errorResponse(MSG.redirectRefused, 400);
      }
      return redirect(denied.redirectTo, denied.headers);
    }

    const label = normaliseClientLabel(form.get("label"));
    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    if (!isRedirectAllowed(approved.request.redirectUri, cfg.allowedRedirectHosts)) {
      return errorResponse(MSG.redirectRefused, 400);
    }
    const verifier = newVerifier();
    const data: UpstreamData = { verifier, label };
    const { state, headers } = await oauth.beginUpstream(approved.request, { data, headers: approved.headers });
    const gh = new URL(GITHUB_AUTHORIZE);
    gh.search = new URLSearchParams({
      client_id: cfg.githubClientId,
      redirect_uri: new URL("/callback", url).href,
      scope: "read:user",
      state,
      code_challenge: await s256(verifier),
      code_challenge_method: "S256",
      allow_signup: "false",
    }).toString();
    return redirect(gh.href, headers);
  } catch (err) {
    if (err instanceof AuthorizationError) return errorResponse(MSG.expired, 400);
    throw err;
  }
}

async function callback(request: Request, env: Env, cfg: WorkerConfig, url: URL): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  let resumed: ResumedUpstream<UpstreamData>;
  try {
    resumed = await oauth.finishUpstream<UpstreamData>(request);
  } catch (err) {
    if (err instanceof AuthorizationError) return errorResponse(MSG.expired, 400);
    throw err;
  }
  const { request: original, data, headers } = resumed;
  if (!isRedirectAllowed(original.redirectUri, cfg.allowedRedirectHosts)) {
    return errorResponse(MSG.redirectRefused, 400, headers);
  }

  const code = url.searchParams.get("code");
  if (url.searchParams.has("error") || !code) {
    // Declined or failed at GitHub: tell the client, which is a validated redirect.
    return redirect(authorizationErrorRedirect(original, "access_denied"), headers);
  }
  if (typeof data?.verifier !== "string" || !isValidClientLabel(data.label)) {
    return errorResponse(MSG.expired, 400, headers);
  }

  let user: { id: string; login: string };
  try {
    const token = await exchangeCode(cfg, code, data.verifier, new URL("/callback", url).href);
    user = await fetchUser(token);
  } catch (err) {
    if (err instanceof UpstreamError) {
      console.error(err.message);
      return errorResponse(MSG.github, 502, headers);
    }
    throw err;
  }

  // ALLOWLIST GATE: after the GitHub lookup, before completeAuthorization, so no grant exists otherwise.
  if (!isAllowed(cfg.allowedGithubIds, user.id)) {
    console.warn("sign-in refused: GitHub account not on the allowlist");
    return redirect(authorizationErrorRedirect(original, "access_denied", "This GitHub account is not allowed on this server."), headers);
  }

  const props: Props = { githubId: user.id, login: user.login, client: data.label };
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: user.id, // numeric, so never contains ':'
    metadata: { login: user.login, client: data.label },
    scope: [SCOPE],
    props, // encrypted at rest by the library; the GitHub token is deliberately not included
  });
  return redirect(redirectTo, headers);
}

export const authHandler = {
  async fetch(request: Request, env: Env, _ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
        return htmlResponse(request.method === "HEAD" ? "" : renderLandingPage());
      }

      const isAuthRoute = url.pathname === "/authorize" || url.pathname === "/callback";
      if (!isAuthRoute) return errorResponse("Not found.", 404);

      const result = loadConfig(env);
      if (!result.ok) {
        console.error(`server not configured: ${result.problems.join("; ")}`);
        return errorResponse(NOT_CONFIGURED_MESSAGE, 500);
      }
      const cfg = result.config;

      if (url.pathname === "/authorize" && request.method === "GET") return await getAuthorize(request, env, cfg);
      if (url.pathname === "/authorize" && request.method === "POST") return await postAuthorize(request, env, cfg, url);
      if (url.pathname === "/callback" && request.method === "GET") return await callback(request, env, cfg, url);
      return errorResponse("Method not allowed.", 405);
    } catch (err) {
      // A bug or an outage (for example KV). Log the kind only; show nothing specific.
      console.error(`auth handler error: ${err instanceof Error ? err.name : typeof err}`);
      return errorResponse(MSG.unexpected, 500);
    }
  },
};
