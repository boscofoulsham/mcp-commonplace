// MemoryStore backed by a private GitHub repository (DESIGN 2.3, 2.5, 6).
// Web APIs only (fetch, TextEncoder, TextDecoder, atob, btoa, crypto.subtle), so it runs in
// Cloudflare Workers and in Node. Must not import fs.ts or any node: module.
//
// Reads and writes use the REST Contents API, one commit per write, with GitHub's blob SHA as the
// version token: GitHub itself checks the expected SHA, so a write costs a single request.
// Snapshots use one GraphQL request that returns the memory folders with blob text, without evals/.
//
// The storage token must never appear in an error: every message taken from GitHub is scrubbed.

import { assertCommitPaths, entryKind, MEMORY_ROOTS, normalisePath } from "../core/paths.ts";
import { MemoryError, type CommitInfo, type CommittedFiles, type FileChange, type LastCommit, type MemoryStore, type Snapshot, type StoredFile, type UnreadFile, type Version } from "../core/types.ts";
import { inexact, isUsedPath, NO_CONTENT, NOT_TEXT, NOT_UTF8, SUBMODULE, SYMLINK, TOO_DEEP, TOO_LARGE, unreadError } from "../core/unread.ts";
import { TtlCache } from "./cache.ts";
import { commitMessage, type CommitOp } from "./commit.ts";
import { gitBlobSha } from "./memory.ts";

export interface GitHubStoreOptions {
  owner: string;
  repo: string;
  /** Default "main". */
  branch?: string;
  /** Fine-grained token scoped to the memory repo: Contents read and write, Metadata read. */
  token: string;
  fetch?: typeof fetch;
  /** Default https://api.github.com */
  apiBase?: string;
  userAgent?: string;
  /** Commit author and committer; GitHub uses the token's owner when absent. */
  author?: { name: string; email: string };
  /** Snapshot cache lifetime. Default 30000; 0 disables the cache. */
  cacheTtlMs?: number;
  now?: () => number;
  /** Injectable for tests. Default setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** First backoff before retrying a 5xx; doubles each time. Default 300. */
  retryBaseMs?: number;
}

const API_VERSION = "2022-11-28";
const ACCEPT_JSON = "application/vnd.github+json";
const ACCEPT_RAW = "application/vnd.github.raw+json";
const DEFAULT_USER_AGENT = "mcp-commonplace";
/** Retries after the first attempt, for 5xx responses only. */
const MAX_RETRIES = 2;
/**
 * Tree levels fetched by the snapshot query. Memory paths have at most 4 segments (DESIGN 2.1); a
 * project document part, projects/<p>/docs/<slug>/part-001.md, has 5.
 */
const TREE_DEPTH = 5;
/** Git mode of a symbolic link (0o120000); such entries are never memory files. */
const SYMLINK_MODE = 0o120000;
/** Files of one snapshot that are read again on their own because their text did not match their hash: each costs a request. */
const MAX_SECOND_READS = 10;
/** Snapshot requests before giving up on a branch that moves during each of them. */
const MAX_SNAPSHOT_READS = 3;
const MAX_UPSTREAM_MESSAGE = 200;

const ACCESS_HINT =
  "Check that the storage token is valid and not expired, that its repository access includes the memory repository, " +
  "and that it has the Contents permission (read and write) and Metadata (read).";

// ---------------------------------------------------------------------------
// Encoding helpers (UTF-8 safe; btoa and atob only ever see byte strings)
// ---------------------------------------------------------------------------

/** Base64 of the UTF-8 bytes of `text`. */
export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Decodes base64 (GitHub wraps it with newlines) to a UTF-8 string. */
export function base64ToUtf8(b64: string): string {
  const binary = atob(b64.replace(/[\r\n\s]/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return decode(bytes);
}

/** Keeps a byte order mark, so that text goes back as it came. */
function decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes);
}

/** Defensive check; full path rules are enforced upstream in core/paths.ts. */
function assertSafePath(path: string): string[] {
  const bad =
    typeof path !== "string" ||
    path.length === 0 ||
    path.includes("..") ||
    path.startsWith("/") ||
    path.includes("\\") ||
    /\p{Cc}/u.test(path);
  const segments = bad ? [] : path.split("/");
  if (bad || segments.some((s) => s.length === 0)) {
    throw new MemoryError("INVALID_PATH", "Invalid memory path", {
      hint: "Use a relative path such as topics/example.md, without '..', a leading '/', backslashes or empty segments.",
    });
  }
  return segments;
}

// ---------------------------------------------------------------------------
// GraphQL snapshot query (static text; all inputs travel as variables)
// ---------------------------------------------------------------------------

function treeSelection(depth: number): string {
  const blob = "... on Blob { oid text byteSize isBinary isTruncated }";
  const nested = depth > 1 ? ` ... on Tree { ${treeSelection(depth - 1)} }` : "";
  return `entries { name type mode oid object { ${blob}${nested} } }`;
}

/**
 * The normal snapshot: the files at the root, a bare list of the folders there, and the contents of the memory folders.
 * evals/ grows with every save and handback, so its contents are never asked for. The head and the root list come from
 * one commit object. The folders are looked up by the branch's full ref next to it (a short name could be a tag), so the store compares their ids with the root
 * list and reads again if the branch moved in between.
 */
export const SNAPSHOT_QUERY = `query MemorySnapshot($owner: String!, $name: String!, $qualifiedName: String!, ${MEMORY_ROOTS.map((r) => `$${r}: String!`).join(", ")}) {
  repository(owner: $owner, name: $name) {
    isEmpty
    ref(qualifiedName: $qualifiedName) { target { oid ... on Commit { tree { ${treeSelection(1)} } } } }
    ${MEMORY_ROOTS.map((r) => `${r}: object(expression: $${r}) { oid ... on Tree { ${treeSelection(TREE_DEPTH - 1)} } }`).join("\n    ")}
  }
}`;

/** Everything, evals/ and folders the server does not know included, all from one commit object. */
export const FULL_SNAPSHOT_QUERY = `query MemoryFullSnapshot($owner: String!, $name: String!, $qualifiedName: String!) {
  repository(owner: $owner, name: $name) {
    isEmpty
    ref(qualifiedName: $qualifiedName) { target { oid ... on Commit { tree { ${treeSelection(TREE_DEPTH)} } } } }
  }
}`;

/**
 * One commit with many file changes (documents: all parts and the index at once). GitHub applies it only if
 * the branch still points at expectedHeadOid. The commit's author is the token's owner: this mutation takes
 * no author, so COMMIT_AUTHOR_NAME and COMMIT_AUTHOR_EMAIL do not apply to it.
 */
export const COMMIT_MUTATION = `mutation MemoryCommit($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}`;

/** Whether paths exist at one commit: null means they do not. */
const absentQuery = (n: number): string => {
  const names = Array.from({ length: n }, (_, i) => `p${i}`);
  return `query MemoryAbsent($owner: String!, $name: String!, ${names.map((p) => `$${p}: String!`).join(", ")}) {
  repository(owner: $owner, name: $name) { ${names.map((p) => `${p}: object(expression: $${p}) { oid }`).join(" ")} }
}`;
};

const LAST_COMMIT_QUERY = `query MemoryLastCommit($owner: String!, $name: String!, $qualifiedName: String!) {
  repository(owner: $owner, name: $name) { ref(qualifiedName: $qualifiedName) { target { oid ... on Commit { committedDate messageHeadline } } } }
}`;

interface GqlEntry {
  name: string;
  type: string;
  mode?: number;
  oid?: string;
  object?: {
    oid?: string;
    text?: string | null;
    byteSize?: number;
    isBinary?: boolean | null;
    isTruncated?: boolean;
    entries?: GqlEntry[] | null;
  } | null;
}

interface GqlResponse {
  data?: {
    repository?:
      | ({ isEmpty?: boolean; ref?: { target?: { oid?: string; tree?: { entries?: GqlEntry[] | null } | null } | null } | null } & {
          [root in (typeof MEMORY_ROOTS)[number]]?: { oid?: string; entries?: GqlEntry[] | null } | null;
        })
      | null;
  } | null;
  errors?: Array<{ type?: string; message?: string }>;
}

interface ContentsFile {
  type?: string;
  sha?: string;
  content?: string;
  encoding?: string;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class GitHubStore implements MemoryStore {
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly apiBase: string;
  private readonly userAgent: string;
  private readonly author?: { name: string; email: string };
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retryBaseMs: number;
  private readonly cache: TtlCache<Snapshot>;

  constructor(opts: GitHubStoreOptions) {
    if (!opts.owner || !opts.repo) throw new Error("GitHubStore needs owner and repo");
    if (!opts.token) throw new Error("GitHubStore needs a token");
    this.owner = opts.owner;
    this.repo = opts.repo;
    this.branch = opts.branch ?? "main";
    this.token = opts.token;
    // Call unbound, so a Worker's global fetch is never invoked with the store as `this`.
    const fetchImpl = opts.fetch ?? fetch;
    this.fetchFn = (input, init) => fetchImpl(input, init);
    this.apiBase = (opts.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
    this.userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
    this.author = opts.author;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.retryBaseMs = opts.retryBaseMs ?? 300;
    this.cache = new TtlCache<Snapshot>(opts.cacheTtlMs ?? 30_000, this.now);
  }

  // -- MemoryStore ----------------------------------------------------------

  async snapshot(opts: { includeEvals?: boolean; fresh?: boolean } = {}): Promise<Snapshot> {
    const includeEvals = opts.includeEvals === true;
    const key = includeEvals ? "evals:1" : "evals:0";
    const cached = opts.fresh ? undefined : this.cache.get(key);
    if (cached) return cloneSnapshot(cached);

    const generation = this.cache.generation;
    const { head, entries } = await this.readTree(includeEvals);
    const files: StoredFile[] = [];
    const truncated: string[] = [];
    const missed: UnreadFile[] = [];
    walkTree(entries, "", TREE_DEPTH, { files, truncated, unread: missed });
    // An edited copy must change nothing else, so a text that is not that of its blob counts as not read.
    const texts = await Promise.all(files.map(blobText));
    const read = files.splice(0);
    const wrong: StoredFile[] = [];
    read.forEach((f, i) => {
      const content = texts[i];
      if (content === undefined) wrong.push(f);
      else files.push({ ...f, content });
    });
    // A second read can get the right text, but not of bytes that are no UTF-8, and only files the tools use are worth it.
    const again = wrong.filter((f) => inexact(f.content) !== NOT_UTF8 && (entryKind(f.path) !== null || (includeEvals && isEvalPath(f.path)))).slice(0, MAX_SECOND_READS);
    const second = new Map(await Promise.all(again.map(async (f) => [f.path, await this.get(f.path).catch(() => null)] as const)));
    for (const f of wrong) {
      const right = second.get(f.path);
      if (right) files.push(right);
      else missed.push({ path: f.path, reason: inexact(f.content) });
    }
    // Each truncated blob costs one or two more requests, so only re-read files the tools can use;
    // large unrelated files in the repository must not exhaust the Worker's subrequest budget.
    for (const path of truncated) {
      if (entryKind(path) === null && !(includeEvals && isEvalPath(path))) {
        missed.push({ path, reason: TOO_LARGE });
        continue;
      }
      try {
        const full = await this.get(path);
        if (full) files.push(full);
        else missed.push({ path, reason: NO_CONTENT });
      } catch (err) {
        const reason = err instanceof MemoryError ? err.details?.reason : undefined;
        if (typeof reason !== "string") throw err;
        missed.push({ path, reason });
      }
    }
    const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    files.sort(byPath);
    // The full snapshot answers "is this written anywhere?", so there every text that could not be read counts.
    const unread = missed.filter((u) => (includeEvals && ![NOT_TEXT, SYMLINK, SUBMODULE].includes(u.reason)) || (isUsedPath(u.path) && u.reason !== TOO_DEEP)).sort(byPath);

    const snap: Snapshot = { head, files, ...(unread.length > 0 ? { unread } : {}) };
    this.cache.set(key, snap, generation);
    return cloneSnapshot(snap);
  }

  /** The head and its tree, from one request; asks again if the branch moved while GitHub put the answer together. */
  private async readTree(everything: boolean): Promise<{ head: string; entries: GqlEntry[] }> {
    const variables = { owner: this.owner, name: this.repo, qualifiedName: `refs/heads/${this.branch}` };
    const body = everything
      ? { query: FULL_SNAPSHOT_QUERY, variables }
      : { query: SNAPSHOT_QUERY, variables: { ...variables, ...Object.fromEntries(MEMORY_ROOTS.map((r) => [r, `${variables.qualifiedName}:${r}`])) } };
    for (let read = 1; ; read++) {
      const { res } = await this.request("POST", `${this.apiBase}/graphql`, { body });
      if (!res.ok) throw await this.failure(res, "snapshot");
      const json = (await readJson(res)) as GqlResponse;
      this.checkGraphQlErrors(res, json);
      const repository = json.data?.repository;
      if (!repository) {
        throw new MemoryError("UPSTREAM_ERROR", "GitHub did not return the memory repository", { hint: ACCESS_HINT });
      }
      if (!repository.ref) {
        // No commit at all yet: an empty memory, and the first write creates the branch. In any other repository the name is wrong.
        if (repository.isEmpty === true) return { head: "", entries: [] };
        throw repository.isEmpty === false ? this.noBranch() : incomplete(`whether the branch "${this.branch}" exists`);
      }
      const target = repository.ref.target;
      const root = target?.tree?.entries;
      if (!target?.oid || !Array.isArray(root)) throw incomplete("the list of files");
      if (everything) return { head: target.oid, entries: root };
      // The root list says which folders are real: a submodule or a symbolic link of that name is skipped.
      const folders = root.flatMap((entry) => {
        const name = MEMORY_ROOTS.find((r) => r === entry.name);
        return name && entry.type === "tree" ? [{ entry, got: repository[name] }] : [];
      });
      if (folders.every(({ entry, got }) => got?.oid !== undefined && got.oid === entry.oid)) {
        const inside = folders.map(({ entry, got }) => ({ ...entry, object: { entries: got?.entries ?? null } }));
        return { head: target.oid, entries: [...root.filter((e) => e.type !== "tree"), ...inside] };
      }
      if (read >= MAX_SNAPSHOT_READS) {
        const empty = folders.find(({ got }) => !got?.oid);
        if (empty) throw incomplete(`the folder ${empty.entry.name}/`);
        throw new MemoryError("UPSTREAM_ERROR", "The memory repository kept changing while it was read", {
          hint: "This is usually temporary; try again shortly.",
        });
      }
    }
  }

  /** Not "the memory is empty": the caller would take every fact for missing. */
  private noBranch(): MemoryError {
    return new MemoryError("UPSTREAM_ERROR", `The memory repository has no branch "${this.branch}", so nothing could be read. This does not mean that the memory is empty.`, {
      hint: "The server's owner has to set MEMORY_BRANCH to the branch that holds the memory (GitHub's default is main), or create this branch.",
      details: { branch: this.branch },
    });
  }

  async get(path: string): Promise<StoredFile | null> {
    const url = this.contentsUrl(path, true);
    const { res } = await this.request("GET", url);
    if (res.status === 404) {
      if (/^No commit found for the ref\b/i.test(await this.upstreamMessage(res))) throw this.noBranch();
      return null;
    }
    if (!res.ok) throw await this.failure(res, "read");
    const body = (await readJson(res)) as ContentsFile | ContentsFile[];
    if (Array.isArray(body) || body.type !== "file") {
      throw new MemoryError("INVALID_PATH", `${path} is not a file`, { hint: "In the memory repository it is a folder, a symbolic link or a submodule. The owner has to remove it before it can be used." });
    }
    if (typeof body.sha !== "string") throw unreadError(path, NO_CONTENT);
    if (body.encoding === "base64" && typeof body.content === "string") {
      return exactFile(path, base64ToUtf8(body.content), body.sha);
    }
    // Files over 1 MB come back with encoding "none" and empty content: fetch the raw bytes.
    const raw = await this.request("GET", url, { accept: ACCEPT_RAW });
    if (raw.res.status === 404) {
      await discard(raw.res);
      throw unreadError(path, NO_CONTENT);
    }
    if (!raw.res.ok) throw await this.failure(raw.res, "read");
    return exactFile(path, decode(new Uint8Array(await raw.res.arrayBuffer())), body.sha);
  }

  async put(path: string, content: string, expectedVersion: Version | null, info: CommitInfo): Promise<StoredFile> {
    const op: CommitOp = expectedVersion === null ? "create" : "put";
    const url = this.contentsUrl(path, false);
    const body: Record<string, unknown> = {
      message: commitMessage(op, path, info),
      content: utf8ToBase64(content),
      branch: this.branch,
      ...this.identity(),
    };
    if (expectedVersion !== null) body.sha = expectedVersion;

    try {
      const { res, retried } = await this.request("PUT", url, { body });
      if (res.ok) {
        const json = (await readJson(res)) as { content?: { sha?: string } };
        const version = json.content?.sha ?? (await gitBlobSha(content));
        return { path, content, version };
      }
      if (res.status === 409 || res.status === 422) {
        const message = await this.upstreamMessage(res);
        if (res.status === 422 && !/\bsha\b/i.test(message)) {
          throw new MemoryError("UPSTREAM_ERROR", `GitHub rejected the write to ${path}: ${message}`);
        }
        const current = await this.currentVersion(path);
        // A retried write may have landed on an attempt that answered 5xx: GitHub then sees our own content.
        if (retried && typeof current === "string" && current === (await gitBlobSha(content))) {
          return { path, content, version: current };
        }
        throw conflict(path, expectedVersion, current);
      }
      throw await this.failure(res, "write");
    } finally {
      this.cache.clear();
    }
  }

  async delete(path: string, expectedVersion: Version, info: CommitInfo): Promise<void> {
    const url = this.contentsUrl(path, false);
    const body = {
      message: commitMessage("delete", path, info),
      sha: expectedVersion,
      branch: this.branch,
      ...this.identity(),
    };
    try {
      const { res, retried } = await this.request("DELETE", url, { body });
      if (res.ok) {
        await discard(res);
        return;
      }
      if (res.status === 404) {
        await discard(res);
        if (retried) return; // An earlier attempt that answered 5xx deleted it.
        throw new MemoryError("NOT_FOUND", `${path} does not exist`);
      }
      if (res.status === 409 || res.status === 422) {
        const message = await this.upstreamMessage(res);
        if (res.status === 422 && !/\bsha\b/i.test(message)) {
          throw new MemoryError("UPSTREAM_ERROR", `GitHub rejected the delete of ${path}: ${message}`);
        }
        const current = await this.currentVersion(path);
        if (current === null) {
          if (retried) return;
          throw new MemoryError("NOT_FOUND", `${path} does not exist`);
        }
        throw conflict(path, expectedVersion, current);
      }
      throw await this.failure(res, "delete");
    } finally {
      this.cache.clear();
    }
  }

  async commitMany(changes: FileChange[], expectedHead: string, info: CommitInfo, subject: string): Promise<CommittedFiles> {
    assertCommitPaths(changes.map((c) => c.path), info.tool);
    for (const c of changes) assertSafePath(c.path);
    await this.assertAbsent(changes.filter((c) => c.create).map((c) => c.path), expectedHead);
    const [headline, ...rest] = commitMessage("put", subject, info).split("\n");
    const input = {
      branch: { repositoryNameWithOwner: `${this.owner}/${this.repo}`, branchName: this.branch },
      message: { headline, body: rest.join("\n").trim() },
      expectedHeadOid: expectedHead,
      fileChanges: {
        additions: changes.filter((c) => c.content !== null).map((c) => ({ path: c.path, contents: utf8ToBase64(c.content as string) })),
        deletions: changes.filter((c) => c.content === null).map((c) => ({ path: c.path })),
      },
    };
    let oid: string | undefined;
    // Whether a try may have made the commit although no answer said so. Only a plain refusal of the only try rules it out.
    let unsure = true;
    try {
      const { res, retried } = await this.request("POST", `${this.apiBase}/graphql`, { body: { query: COMMIT_MUTATION, variables: { input } } });
      unsure = retried || res.status >= 500;
      if (!res.ok) throw await this.failure(res, "write");
      unsure = true;
      const json = (await readJson(res)) as GqlResponse & { data?: { createCommitOnBranch?: { commit?: { oid?: string } } | null } | null };
      const errors = json.errors ?? [];
      // An error of a known type is a refusal. One without a type can be a timeout inside GitHub.
      if (errors.length > 0) unsure = retried || errors.some((e) => !e.type);
      // The branch moved since the snapshot (another write, or an earlier attempt of this one that answered 5xx).
      if (errors.some((e) => e.type === "STALE_DATA" || /expected branch to point to/i.test(e.message ?? ""))) {
        throw new MemoryError("VERSION_CONFLICT", "The memory changed since it was read", { hint: "Read again and retry." });
      }
      this.checkGraphQlErrors(res, json);
      oid = json.data?.createCommitOnBranch?.commit?.oid;
      if (!oid) {
        throw new MemoryError("UPSTREAM_ERROR", "GitHub did not confirm the commit", { hint: "Check the memory repository's history, then retry." });
      }
    } catch (err) {
      if (!unsure || !(err instanceof MemoryError)) throw err;
      throw new MemoryError(err.code, err.message, { hint: err.hint, details: { ...err.details, maybe_written: true } });
    } finally {
      this.cache.clear();
    }
    const out: CommittedFiles = [];
    for (const c of changes) if (c.content !== null) out.push({ path: c.path, content: c.content, version: await gitBlobSha(c.content) });
    // Not enumerable, so a caller that compares or spreads the list sees only the files.
    return Object.defineProperty(out, "commit", { value: oid, enumerable: false });
  }

  /** The commit's additions replace whatever is there, so new files are looked up first, at the head the commit is tied to. */
  private async assertAbsent(paths: string[], head: string): Promise<void> {
    if (paths.length === 0) return;
    const variables = { owner: this.owner, name: this.repo, ...Object.fromEntries(paths.map((p, i) => [`p${i}`, `${head}:${p}`])) };
    const { res } = await this.request("POST", `${this.apiBase}/graphql`, { body: { query: absentQuery(paths.length), variables } });
    if (!res.ok) throw await this.failure(res, "read");
    const json = (await readJson(res)) as { errors?: GqlResponse["errors"]; data?: { repository?: Record<string, { oid?: string } | null> | null } | null };
    this.checkGraphQlErrors(res, json as GqlResponse);
    paths.forEach((path, i) => {
      const found = json.data?.repository?.[`p${i}`];
      if (found === undefined) throw incomplete(`whether ${path} exists`);
      if (found !== null) throw unreadError(path, "GitHub left it out of the memory it sent");
    });
  }

  async lastCommit(): Promise<LastCommit | null> {
    const variables = { owner: this.owner, name: this.repo, qualifiedName: `refs/heads/${this.branch}` };
    const { res } = await this.request("POST", `${this.apiBase}/graphql`, { body: { query: LAST_COMMIT_QUERY, variables } });
    if (!res.ok) throw await this.failure(res, "read");
    const json = (await readJson(res)) as { errors?: GqlResponse["errors"]; data?: { repository?: { ref?: { target?: { oid?: string; committedDate?: string; messageHeadline?: string } | null } | null } | null } | null };
    this.checkGraphQlErrors(res, json as GqlResponse);
    const target = json.data?.repository?.ref?.target;
    return target?.oid && target.committedDate ? { head: target.oid, at: target.committedDate, subject: target.messageHeadline ?? "" } : null;
  }

  // -- HTTP -----------------------------------------------------------------

  private contentsUrl(path: string, withRef: boolean): string {
    const segments = assertSafePath(path).map(encodeURIComponent).join("/");
    const base = `${this.apiBase}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents/${segments}`;
    return withRef ? `${base}?ref=${encodeURIComponent(this.branch)}` : base;
  }

  private identity(): Record<string, unknown> {
    if (!this.author) return {};
    const who = { name: this.author.name, email: this.author.email };
    return { committer: who, author: who };
  }

  /** One logical request: retries 5xx twice with exponential backoff; network failures are UPSTREAM_ERROR. */
  private async request(
    method: string,
    url: string,
    opts: { body?: unknown; accept?: string } = {},
  ): Promise<{ res: Response; retried: boolean }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: opts.accept ?? ACCEPT_JSON,
      "X-GitHub-Api-Version": API_VERSION,
      "User-Agent": this.userAgent,
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    const init: RequestInit = { method, headers };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(url, init);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new MemoryError("UPSTREAM_ERROR", `Could not reach GitHub: ${this.scrub(detail)}`, {
          hint: "This is usually temporary; try again shortly.",
        });
      }
      if (res.status >= 500 && attempt < MAX_RETRIES) {
        await discard(res);
        await this.sleep(this.retryBaseMs * 2 ** attempt);
        continue;
      }
      return { res, retried: attempt > 0 };
    }
  }

  /** Maps a non-success response to a MemoryError. Never includes the token. */
  private async failure(res: Response, action: string): Promise<MemoryError> {
    const message = await this.upstreamMessage(res);
    const rate = this.rateLimit(res, message);
    if (rate) return rate;
    if (res.status === 401 || res.status === 403) {
      return new MemoryError("UPSTREAM_ERROR", `GitHub refused the ${action} (HTTP ${res.status}): ${message}`, {
        hint: ACCESS_HINT,
        details: { status: res.status },
      });
    }
    if (res.status === 404) {
      return new MemoryError("UPSTREAM_ERROR", `GitHub could not find the memory repository or branch (HTTP 404)`, {
        hint: `Check the repository and branch names. ${ACCESS_HINT}`,
        details: { status: 404 },
      });
    }
    if (res.status >= 500) {
      return new MemoryError("UPSTREAM_ERROR", `GitHub is unavailable (HTTP ${res.status}) after ${MAX_RETRIES} retries`, {
        hint: "This is usually temporary; try again shortly.",
        details: { status: res.status },
      });
    }
    return new MemoryError("UPSTREAM_ERROR", `GitHub rejected the ${action} (HTTP ${res.status}): ${message}`, {
      details: { status: res.status },
    });
  }

  private rateLimit(res: Response, message: string): MemoryError | null {
    const remaining = res.headers.get("x-ratelimit-remaining");
    const retryAfter = res.headers.get("retry-after");
    const limited =
      res.status === 429 ||
      (res.status === 403 && (remaining === "0" || retryAfter !== null)) ||
      (res.status === 403 && /rate limit/i.test(message));
    if (!limited) return null;
    return rateLimited(res, this.now());
  }

  private checkGraphQlErrors(res: Response, json: GqlResponse): void {
    const errors = json.errors ?? [];
    if (errors.length === 0) return;
    const text = errors.map((e) => e.message ?? "").join("; ");
    if (errors.some((e) => e.type === "RATE_LIMITED") || res.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(text)) {
      throw rateLimited(res, this.now());
    }
    const notFound = errors.some((e) => e.type === "NOT_FOUND" || e.type === "FORBIDDEN");
    throw new MemoryError("UPSTREAM_ERROR", `GitHub GraphQL error: ${this.scrub(text).slice(0, MAX_UPSTREAM_MESSAGE)}`, {
      hint: notFound ? ACCESS_HINT : undefined,
    });
  }

  /** GitHub's own error message, scrubbed and capped. Consumes the body. */
  private async upstreamMessage(res: Response): Promise<string> {
    let text: string;
    try {
      text = await res.text();
    } catch {
      return "no message";
    }
    let message = text;
    try {
      const parsed = JSON.parse(text) as { message?: unknown };
      if (typeof parsed.message === "string") message = parsed.message;
    } catch {
      // Not JSON; use the text as is.
    }
    const clean = this.scrub(message).replace(/\s+/g, " ").trim().slice(0, MAX_UPSTREAM_MESSAGE);
    return clean || "no message";
  }

  /** Version of the file now, for conflict details: null if it does not exist, undefined if unknown. */
  private async currentVersion(path: string): Promise<string | null | undefined> {
    try {
      return (await this.get(path))?.version ?? null;
    } catch {
      return undefined;
    }
  }

  private scrub(text: string): string {
    return this.token ? text.split(this.token).join("[redacted]") : text;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function conflict(path: string, expectedVersion: Version | null, current: string | null | undefined): MemoryError {
  if (expectedVersion === null) {
    if (current === undefined) {
      return new MemoryError("ALREADY_EXISTS", `${path} already exists`, {
        hint: "Read the file and write again with its version, or append to it.",
      });
    }
    if (current !== null) {
      return new MemoryError("ALREADY_EXISTS", `${path} already exists`, {
        details: { current },
        hint: "Read the file and write again with its version, or append to it.",
      });
    }
    // The branch moved under us while creating; the caller may retry.
    return new MemoryError("VERSION_CONFLICT", `${path} changed while it was being created`, {
      details: { current: null },
      hint: "Try again.",
    });
  }
  if (current === null) return new MemoryError("NOT_FOUND", `${path} does not exist`);
  return new MemoryError("VERSION_CONFLICT", `${path} has changed since you read it`, {
    details: current === undefined ? undefined : { current },
    hint: "Read the file again and retry with the new version.",
  });
}

function rateLimited(res: Response, nowMs: number): MemoryError {
  const retryAfter = res.headers.get("retry-after");
  const reset = res.headers.get("x-ratelimit-reset");
  let retryAfterSeconds = 60; // GitHub: otherwise wait at least one minute.
  let resetAt: string | undefined;
  if (retryAfter !== null && /^\d+$/.test(retryAfter.trim())) {
    retryAfterSeconds = Number(retryAfter.trim());
  } else if (reset !== null && /^\d+$/.test(reset.trim())) {
    const resetMs = Number(reset.trim()) * 1000;
    retryAfterSeconds = Math.max(0, Math.ceil((resetMs - nowMs) / 1000));
    resetAt = new Date(resetMs).toISOString();
  }
  return new MemoryError("RATE_LIMITED", `GitHub rate limit reached; retry in ${retryAfterSeconds} seconds`, {
    hint: "Wait before retrying; memory reads are cached, so fewer calls help.",
    details: resetAt ? { retryAfterSeconds, resetAt } : { retryAfterSeconds },
  });
}

function incomplete(what: string): MemoryError {
  return new MemoryError("UPSTREAM_ERROR", `GitHub's answer left out ${what}`, { hint: "Nothing was changed. This is usually temporary; try again shortly." });
}

/** A file with the text GitHub sent, if that is all of it: an edited copy must change nothing else. */
async function exactFile(path: string, content: string, sha: string): Promise<StoredFile> {
  if (content.includes("\0")) throw unreadError(path, NOT_TEXT);
  if ((await gitBlobSha(content)) !== sha) throw unreadError(path, inexact(content));
  return { path, content, version: sha };
}

/** Blobs whose text was found right, with whether GitHub left out their byte order mark: each is hashed once per isolate. */
const rightBlobs = new Map<Version, { length: number; mark: string }>();
const MAX_RIGHT_BLOBS = 5000;

/** The text of the file's blob, or undefined when GitHub sent something else, such as U+FFFD for bytes that are no UTF-8. */
async function blobText({ content, version }: StoredFile): Promise<string | undefined> {
  const known = rightBlobs.get(version);
  if (known?.length === content.length) return known.mark + content;
  for (const mark of ["", "\uFEFF"]) {
    if ((await gitBlobSha(mark + content)) !== version) continue;
    if (rightBlobs.size >= MAX_RIGHT_BLOBS) rightBlobs.clear();
    rightBlobs.set(version, { length: content.length, mark });
    return mark + content;
  }
  return undefined;
}

/** `depth` is how many levels the query asked for: the folders on the last one come without their contents. */
function walkTree(entries: GqlEntry[], prefix: string, depth: number, out: { files: StoredFile[]; truncated: string[]; unread: UnreadFile[] }): void {
  for (const entry of entries) {
    if (!entry || typeof entry.name !== "string" || entry.name.startsWith(".")) continue;
    const path = prefix + entry.name;
    const obj = entry.object;
    if (entry.type === "tree") {
      if (depth <= 1) {
        out.unread.push({ path, reason: TOO_DEEP });
        continue;
      }
      if (!Array.isArray(obj?.entries)) throw incomplete(`what is in the folder ${path}/`);
      walkTree(obj.entries, `${path}/`, depth - 1, out);
      continue;
    }
    const unread = (reason: string): unknown => out.unread.push({ path, reason });
    if (entry.type !== "blob") unread(SUBMODULE);
    else if (entry.mode === SYMLINK_MODE) unread(SYMLINK);
    else if (obj?.isBinary === true) unread(NOT_TEXT);
    else if (typeof obj?.oid !== "string") unread(NO_CONTENT);
    else if (obj.isTruncated) out.truncated.push(path);
    else if (typeof obj.text !== "string") unread(NO_CONTENT);
    else out.files.push({ path, content: obj.text, version: obj.oid });
  }
}

function isEvalPath(path: string): boolean {
  try {
    normalisePath(path, { allowEvals: true });
    return path.startsWith("evals/");
  } catch {
    return false;
  }
}

function cloneSnapshot(s: Snapshot): Snapshot {
  return { head: s.head, files: s.files.map((f) => ({ ...f })), ...(s.unread ? { unread: s.unread.map((u) => ({ ...u })) } : {}) };
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw new MemoryError("UPSTREAM_ERROR", "GitHub returned a response that is not valid JSON");
  }
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Already consumed or closed.
  }
}
