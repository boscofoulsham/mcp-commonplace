// Parse and validate the Worker's vars and secrets into a typed config.
// Pure: no Workers imports, unit tested in plain Node. Problems name the setting, never its value,
// so a misconfigured secret can be reported without leaking it.
import { isLoopbackHost, parseHosts, parseIds } from "./allowlist.ts";

/** The vars and secrets config.ts reads; `Env` is assignable to this. */
export interface ConfigInput {
  MCP_RESOURCE?: string;
  ALLOWED_GITHUB_IDS?: string;
  ALLOWED_REDIRECT_HOSTS?: string;
  MEMORY_REPO?: string;
  MEMORY_BRANCH?: string;
  COMMIT_AUTHOR_NAME?: string;
  COMMIT_AUTHOR_EMAIL?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  MEMORY_GITHUB_TOKEN?: string;
  DASHBOARD_ORIGINS?: string;
}

export interface WorkerConfig {
  /** Canonical MCP URL clients connect to; every token is bound to it. */
  resource: string;
  allowedGithubIds: ReadonlySet<string>;
  allowedRedirectHosts: readonly string[];
  memoryRepo: { owner: string; repo: string };
  memoryBranch: string;
  commitAuthor?: { name: string; email: string };
  githubClientId: string;
  githubClientSecret: string;
  memoryGithubToken: string;
  /** Origins that may read /api/* from a browser. Absent: none. */
  dashboardOrigins?: readonly string[];
}

export type ConfigResult = { ok: true; config: WorkerConfig } | { ok: false; problems: string[] };

export const DEFAULT_REDIRECT_HOSTS = "claude.ai,localhost,127.0.0.1";
export const DEFAULT_BRANCH = "main";

/** Shown to anyone who reaches a misconfigured Worker. Deliberately says nothing specific. */
export const NOT_CONFIGURED_MESSAGE =
  "This server is not configured yet. The owner needs to set its vars and secrets (see the README).";

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;
const EMAIL = /^[^\s@<>]{1,64}@[^\s@<>]{1,190}\.[^\s@<>]{2,}$/;
// Control characters, used to keep commit author fields on one line.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Values copied from wrangler.toml placeholders, e.g. "<your-numeric-github-id>", must never work. */
function isPlaceholder(value: string): boolean {
  return value.includes("<") || value.includes(">");
}

function present(value: string | undefined): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Validate MCP_RESOURCE: https URL whose path is /mcp, or http on localhost / 127.0.0.1 for wrangler dev. */
export function checkResource(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "MCP_RESOURCE is not a valid URL";
  }
  if (url.href !== value) return "MCP_RESOURCE must be in canonical form (lowercase host, no default port, no trailing slash after /mcp)";
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return "MCP_RESOURCE must not contain userinfo, a query or a fragment";
  }
  // The Worker serves MCP at exactly /mcp, and the OAuth library requires the API route to sit under the resource.
  if (url.pathname !== "/mcp") return "MCP_RESOURCE must be the server origin followed by /mcp";
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return null;
  return "MCP_RESOURCE must use https (http is allowed only on localhost or 127.0.0.1)";
}

const SETTINGS: Record<keyof ConfigInput, true> = {
  MCP_RESOURCE: true,
  ALLOWED_GITHUB_IDS: true,
  ALLOWED_REDIRECT_HOSTS: true,
  MEMORY_REPO: true,
  MEMORY_BRANCH: true,
  COMMIT_AUTHOR_NAME: true,
  COMMIT_AUTHOR_EMAIL: true,
  GITHUB_CLIENT_ID: true,
  GITHUB_CLIENT_SECRET: true,
  MEMORY_GITHUB_TOKEN: true,
  DASHBOARD_ORIGINS: true,
};

/** Exactly an https origin as a browser sends it: no path, trailing slash, wildcard or default port. */
function isHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value && !value.includes("*");
  } catch {
    return false;
  }
}

export function loadConfig(env: ConfigInput): ConfigResult {
  const problems: string[] = [];

  // Reject placeholders in every setting first, whatever else is wrong with it.
  for (const key of Object.keys(SETTINGS) as (keyof ConfigInput)[]) {
    const value = env[key];
    if (typeof value === "string" && isPlaceholder(value)) problems.push(`${key} still holds a placeholder value`);
  }
  const usable = (key: keyof ConfigInput): string | undefined => {
    const value = env[key];
    return present(value) && !isPlaceholder(value) ? value.trim() : undefined;
  };
  const placeholder = (key: keyof ConfigInput): boolean => typeof env[key] === "string" && isPlaceholder(env[key] as string);

  // MCP_RESOURCE
  const resource = usable("MCP_RESOURCE");
  if (resource === undefined) {
    if (!placeholder("MCP_RESOURCE")) problems.push("MCP_RESOURCE is not set");
  } else {
    const problem = checkResource(resource);
    if (problem) problems.push(problem);
  }

  // ALLOWED_GITHUB_IDS
  const idsRaw = usable("ALLOWED_GITHUB_IDS");
  const { ids, invalid } = parseIds(idsRaw);
  if (!placeholder("ALLOWED_GITHUB_IDS")) {
    if (invalid.length > 0) problems.push("ALLOWED_GITHUB_IDS must hold numeric GitHub user ids only (not logins)");
    else if (ids.size === 0) problems.push("ALLOWED_GITHUB_IDS must list at least one numeric GitHub user id");
  }

  // ALLOWED_REDIRECT_HOSTS
  let hosts: string[] = [];
  if (!placeholder("ALLOWED_REDIRECT_HOSTS")) {
    hosts = parseHosts(usable("ALLOWED_REDIRECT_HOSTS") ?? DEFAULT_REDIRECT_HOSTS);
    if (hosts.length === 0) problems.push("ALLOWED_REDIRECT_HOSTS must list at least one host");
    else if (hosts.some((h) => !HOSTNAME.test(h))) {
      problems.push("ALLOWED_REDIRECT_HOSTS must hold bare hostnames (no scheme, port or path)");
    }
  }

  // MEMORY_REPO
  let memoryRepo = { owner: "", repo: "" };
  const repoRaw = usable("MEMORY_REPO");
  if (repoRaw === undefined) {
    if (!placeholder("MEMORY_REPO")) problems.push("MEMORY_REPO is not set");
  } else {
    const parts = repoRaw.split("/");
    const [owner, repo] = parts;
    if (parts.length !== 2 || !owner || !repo || !GITHUB_OWNER.test(owner) || !GITHUB_REPO.test(repo) || repo === "." || repo === "..") {
      problems.push('MEMORY_REPO must be "owner/name"');
    } else {
      memoryRepo = { owner, repo };
    }
  }

  // MEMORY_BRANCH
  const branch = usable("MEMORY_BRANCH") ?? DEFAULT_BRANCH;
  if (!placeholder("MEMORY_BRANCH") && (!BRANCH.test(branch) || branch.includes("..") || branch.startsWith("/") || branch.endsWith("/"))) {
    problems.push("MEMORY_BRANCH is not a valid branch name");
  }

  // COMMIT_AUTHOR_NAME and COMMIT_AUTHOR_EMAIL: optional, but both or neither.
  let commitAuthor: WorkerConfig["commitAuthor"];
  const authorName = usable("COMMIT_AUTHOR_NAME");
  const authorEmail = usable("COMMIT_AUTHOR_EMAIL");
  if (authorName !== undefined || authorEmail !== undefined) {
    if (authorName === undefined || authorEmail === undefined) {
      problems.push("COMMIT_AUTHOR_NAME and COMMIT_AUTHOR_EMAIL must be set together");
    } else if (authorName.length > 100 || CONTROL.test(authorName)) {
      problems.push("COMMIT_AUTHOR_NAME must be one line of at most 100 characters");
    } else if (!EMAIL.test(authorEmail)) {
      problems.push("COMMIT_AUTHOR_EMAIL is not a valid email address");
    } else {
      commitAuthor = { name: authorName, email: authorEmail };
    }
  }

  // DASHBOARD_ORIGINS: optional.
  const dashboardOrigins = (usable("DASHBOARD_ORIGINS") ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o !== "");
  if (!dashboardOrigins.every(isHttpsOrigin)) {
    problems.push("DASHBOARD_ORIGINS must hold exact https origins, e.g. https://dash.example.com (no path, slash or wildcard)");
  }

  // Secrets: presence only. Never echo them.
  for (const key of ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "MEMORY_GITHUB_TOKEN"] as const) {
    if (usable(key) === undefined && !placeholder(key)) problems.push(`${key} is not set (use wrangler secret put ${key})`);
  }

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    config: {
      resource: resource as string,
      allowedGithubIds: ids,
      allowedRedirectHosts: hosts,
      memoryRepo,
      memoryBranch: branch,
      ...(commitAuthor ? { commitAuthor } : {}),
      githubClientId: usable("GITHUB_CLIENT_ID") as string,
      githubClientSecret: usable("GITHUB_CLIENT_SECRET") as string,
      memoryGithubToken: usable("MEMORY_GITHUB_TOKEN") as string,
      ...(dashboardOrigins.length > 0 ? { dashboardOrigins } : {}),
    },
  };
}
