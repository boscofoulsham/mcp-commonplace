// HTML for the consent, error and landing pages. No scripts, no external resources.
// Every value that reaches the page is escaped: client names come from dynamic registration,
// so an attacker chooses them.
import { CLIENT_LABEL_PATTERN } from "./allowlist.ts";

export const REPO_URL = "https://github.com/boscofoulsham/mcp-commonplace";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
}

const STYLE = `
body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1f2328;background:#fff}
h1{font-size:1.4rem;margin:0 0 1rem}
.warn{border:1px solid #d4a72c;background:#fff8c5;padding:.75rem 1rem;border-radius:6px}
label{display:block;margin:1.25rem 0 .25rem;font-weight:600}
input[type=text]{font:inherit;padding:.4rem .5rem;width:100%;box-sizing:border-box;border:1px solid #8c959f;border-radius:6px}
.hint{color:#59636e;font-size:.9rem;margin:.25rem 0 0}
.actions{margin-top:1.5rem;display:flex;gap:.75rem}
button{font:inherit;padding:.5rem 1.25rem;border-radius:6px;border:1px solid #8c959f;background:#f6f8fa;cursor:pointer}
button.primary{background:#1f883d;border-color:#1a7f37;color:#fff}
code{font-size:.9em}
`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
${body}
</body>
</html>`;
}

export interface ConsentPageInput {
  clientName: string;
  redirectHost: string;
  handle: string;
  suggestedLabel: string;
  /** Hostname of a CIMD client's verified client ID, if any. */
  clientDomain?: string;
  /** The redirect goes to an app on this computer. */
  redirectIsLoopback?: boolean;
}

export function renderConsentPage(input: ConsentPageInput): string {
  const name = escapeHtml(input.clientName);
  const host = escapeHtml(input.redirectHost);
  const origin = input.clientDomain
    ? `<p>Published by <strong>${escapeHtml(input.clientDomain)}</strong>.</p>`
    : `<p>This app registered itself, so its name is not verified.</p>`;
  const loopback = input.redirectIsLoopback
    ? `<p><strong>This sends access to an app on your computer.</strong> Continue only if you have just started connecting from it (for example Claude Code).</p>`
    : "";
  return page(
    "Allow access to your memory?",
    `<h1>Allow <strong>${name}</strong> to read and write your memory?</h1>
${origin}
<div class="warn">
<p>Access will be sent to <strong>${host}</strong>.</p>
<p>Only allow this if you started connecting an app that you trust and it uses that address. If you did not start this, choose Deny.</p>
${loopback}</div>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escapeHtml(input.handle)}">
<label for="label">Name this connection</label>
<input type="text" id="label" name="label" value="${escapeHtml(input.suggestedLabel)}" pattern="${CLIENT_LABEL_PATTERN}" maxlength="32" required autocomplete="off" spellcheck="false">
<p class="hint">Lowercase letters, digits and hyphens, for example <code>claude-work</code>, <code>claude-code</code> or <code>grok</code>. Every change this connection makes is recorded under this name.</p>
<p>Next you will sign in with GitHub so this server can check that you are on its allowlist.</p>
<div class="actions">
<button type="submit" name="decision" value="approve" class="primary">Allow</button>
<button type="submit" name="decision" value="deny" formnovalidate>Deny</button>
</div>
</form>`,
  );
}

export function renderErrorPage(message: string): string {
  return page(
    "Something went wrong",
    `<h1>Something went wrong</h1>
<p>${escapeHtml(message)}</p>
<p>You can close this window and start connecting again from your app.</p>`,
  );
}

export function renderLandingPage(): string {
  return page(
    "mcp-commonplace",
    `<h1>mcp-commonplace</h1>
<p>This is a private memory server for AI agents, using the Model Context Protocol (MCP). Its owner connects Claude, Claude Code and other agents to it at <code>/mcp</code>, and signs in with GitHub. Access is limited to an allowlist.</p>
<p>The code is open source: <a href="${escapeHtml(REPO_URL)}">${escapeHtml(REPO_URL)}</a>.</p>`,
  );
}

/**
 * Headers for every HTML page this Worker sends, merged over `base` (for the consent page,
 * the helper's binding cookie, X-Frame-Options and no-store). `formTargets` lists extra
 * origins the consent form may end up at: browsers apply `form-action` to the redirect after
 * a form post, so the GitHub sign-in and the client's own redirect (on Deny) must be listed.
 */
export function pageHeaders(base?: Headers, formTargets: readonly string[] = []): Headers {
  const headers = new Headers(base);
  const formAction = ["'self'", ...formTargets.filter(isCspSourceSafe)].join(" ");
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
  );
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
  return headers;
}

/** An http(s) origin with nothing that could break out of a CSP source list. */
function isCspSourceSafe(origin: string): boolean {
  return /^https?:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/.test(origin);
}

export function htmlResponse(html: string, status = 200, headers?: Headers): Response {
  return new Response(html, { status, headers: headers ?? pageHeaders() });
}

export function errorResponse(message: string, status: number, base?: Headers): Response {
  return htmlResponse(renderErrorPage(message), status, pageHeaders(base));
}
