// Pure allowlist helpers: no Workers imports, unit tested in plain Node.

/** Numeric GitHub user id, as GitHub reports it (`id` on GET /user). */
const GITHUB_ID = /^[1-9][0-9]{0,19}$/;

export interface ParsedIds {
  ids: Set<string>;
  /** Entries that are not numeric GitHub ids (logins, placeholders, typos). */
  invalid: string[];
}

/** Parse a comma-separated list of numeric GitHub user ids. Blank entries are ignored. */
export function parseIds(raw: string | undefined): ParsedIds {
  const ids = new Set<string>();
  const invalid: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const entry = part.trim();
    if (entry === "") continue;
    if (GITHUB_ID.test(entry)) ids.add(entry);
    else invalid.push(entry);
  }
  return { ids, invalid };
}

/** True when the GitHub user id is on the allowlist. Compares numeric ids, never logins. */
export function isAllowed(ids: ReadonlySet<string> | readonly string[], githubId: number | string | undefined | null): boolean {
  if (githubId === undefined || githubId === null) return false;
  const id = String(githubId);
  if (!GITHUB_ID.test(id)) return false;
  return ids instanceof Set ? ids.has(id) : (ids as readonly string[]).includes(id);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

/** Parse a comma-separated host list into lowercase hostnames. */
export function parseHosts(raw: string): string[] {
  return raw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
}

/**
 * Whether an OAuth redirect URI may receive authorisation codes from this server.
 * The host must match an entry exactly (no subdomains). `localhost` and `127.0.0.1` may use
 * any port and plain http (Claude Code's loopback callback); every other host needs https
 * on the default port. URIs with userinfo or a fragment are refused.
 */
export function isRedirectAllowed(redirectUri: string, hosts: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") return false;
  const host = url.hostname.toLowerCase();
  if (!hosts.includes(host)) return false;
  if (LOOPBACK_HOSTS.has(host)) return url.protocol === "http:" || url.protocol === "https:";
  return url.protocol === "https:" && url.port === "";
}

/** True for a host that only reaches the user's own machine. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

export const CLIENT_LABEL_PATTERN = "[a-z0-9-]{1,32}";
const CLIENT_LABEL = new RegExp(`^${CLIENT_LABEL_PATTERN}$`);
export const DEFAULT_CLIENT_LABEL = "client";

/**
 * Turn free text into a client label slug (`[a-z0-9-]{1,32}`), e.g. "Claude Work" becomes
 * "claude-work". Anything that leaves nothing usable becomes "client".
 */
export function normaliseClientLabel(input: unknown): string {
  if (typeof input !== "string") return DEFAULT_CLIENT_LABEL;
  const slug = input
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // drop accents left as combining marks
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 32)
    .replace(/-+$/, "");
  return CLIENT_LABEL.test(slug) ? slug : DEFAULT_CLIENT_LABEL;
}

/** Strict check for a label that has already been normalised. */
export function isValidClientLabel(label: unknown): label is string {
  return typeof label === "string" && CLIENT_LABEL.test(label);
}
