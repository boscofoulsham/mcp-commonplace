import { describe, expect, it } from "vitest";
import { MemoryError, type CommitInfo } from "../src/core/types.ts";
import { FULL_SNAPSHOT_QUERY, GitHubStore, SNAPSHOT_QUERY, base64ToUtf8, utf8ToBase64 } from "../src/store/github.ts";
import { gitBlobSha } from "../src/store/memory.ts";
import { snapshotAnswer, type TreeNode } from "./snapshot-fake.ts";

// Synthetic token: never a real credential. The fake echoes it back in error bodies to prove scrubbing.
const TOKEN = "github_pat_SYNTHETIC0000000000000000000000_test";
const API = "https://api.example.test";
const info: CommitInfo = {
  tool: "memory_append",
  actor: { client: "claude-work", user: "octocat", clientInfo: "Claude Desktop" },
};

interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

interface FakeFile {
  content: string;
  sha: string;
  binary?: boolean;
  symlink?: boolean;
}

interface WriteBody {
  content?: string;
  sha?: string;
  branch?: string;
  message?: string;
  author?: unknown;
  committer?: unknown;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** In-memory GitHub with Contents API and GraphQL semantics close enough to catch mistakes. */
class FakeGitHub {
  files = new Map<string, FakeFile>();
  requests: Recorded[] = [];
  commits: Array<{ message: string; path: string; author?: unknown; committer?: unknown }> = [];
  /** Responses served before normal handling, one per request. */
  queued: Array<() => Response> = [];
  /** Commit the write but answer 502 on the next write (simulates a lost response). */
  loseNextWriteResponse = false;
  headSha = "c0ffee0000000000000000000000000000000001";
  graphqlOverride?: (vars: Record<string, string>, query: string) => Response;
  /** Entries at the root besides the files, e.g. a submodule. */
  extra: TreeNode[] = [];
  /** Runs once between GitHub reading the head and reading the folders. */
  between?: () => void;
  /** Files bigger than this are served like GitHub serves files over 1 MB. */
  largeThreshold = 1024 * 1024;

  async seed(entries: Record<string, string>): Promise<void> {
    for (const [path, content] of Object.entries(entries)) {
      this.files.set(path, { content, sha: await gitBlobSha(content) });
    }
  }

  fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const body = (typeof init?.body === "string" ? JSON.parse(init.body) : {}) as WriteBody;
    this.requests.push({ method: init?.method ?? "GET", url, headers, body });
    const next = this.queued.shift();
    if (next) return next();
    if (headers.Authorization !== `Bearer ${TOKEN}`) return json(401, { message: "Bad credentials" });
    return this.handle(init?.method ?? "GET", new URL(url), headers, body);
  };

  private async handle(method: string, url: URL, headers: Record<string, string>, body: WriteBody): Promise<Response> {
    if (url.pathname === "/graphql" && method === "POST") return this.graphql(body as unknown as { query: string; variables: Record<string, string> });
    const m = /^\/repos\/octo-org\/memory\/contents\/(.+)$/.exec(url.pathname);
    if (!m) return json(404, { message: "Not Found" });
    const path = m[1]!.split("/").map(decodeURIComponent).join("/");
    const file = this.files.get(path);

    if (method === "GET") {
      if (url.searchParams.get("ref") !== "main") return json(404, { message: "No commit found for the ref" });
      if (!file) return json(404, { message: "Not Found" });
      const size = new TextEncoder().encode(file.content).length;
      if (headers.Accept === "application/vnd.github.raw+json") return new Response(file.content, { status: 200 });
      if (size > this.largeThreshold) {
        return json(200, { type: "file", path, sha: file.sha, size, content: "", encoding: "none" });
      }
      const b64 = Buffer.from(file.content, "utf8").toString("base64").replace(/(.{60})/g, "$1\n");
      return json(200, { type: "file", path, sha: file.sha, size, content: b64, encoding: "base64" });
    }

    if (method === "PUT") {
      if (body.branch !== "main") return json(404, { message: "Branch not found" });
      const content = Buffer.from(body.content ?? "", "base64").toString("utf8");
      if (file && body.sha === undefined) return json(422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' });
      if (!file && body.sha !== undefined) return json(422, { message: `Invalid request.\n\n"sha" does not match ${path}` });
      if (file && body.sha !== file.sha) return json(409, { message: `${path} does not match ${body.sha}` });
      const sha = await gitBlobSha(content);
      this.files.set(path, { content, sha });
      this.commits.push({ message: body.message ?? "", path, author: body.author, committer: body.committer });
      if (this.loseNextWriteResponse) {
        this.loseNextWriteResponse = false;
        return json(502, { message: "Server Error" });
      }
      return json(file ? 200 : 201, { content: { path, sha }, commit: { sha: "commit-" + sha } });
    }

    if (method === "DELETE") {
      if (!file) return json(404, { message: "Not Found" });
      if (body.sha !== file.sha) return json(409, { message: `${path} does not match ${body.sha}` });
      this.files.delete(path);
      this.commits.push({ message: body.message ?? "", path });
      if (this.loseNextWriteResponse) {
        this.loseNextWriteResponse = false;
        return json(502, { message: "Server Error" });
      }
      return json(200, { content: null, commit: { sha: "commit-del" } });
    }
    return json(405, { message: "Method not allowed" });
  }

  private graphql(body: { query: string; variables: Record<string, string> }): Response {
    if (this.graphqlOverride) return this.graphqlOverride(body.variables, body.query);
    const v = body.variables;
    if (v.owner !== "octo-org" || v.name !== "memory") {
      return json(200, { data: { repository: null }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }] });
    }
    const [head, root] = [this.headSha, this.tree()];
    const between = this.between;
    delete this.between;
    between?.();
    return json(200, snapshotAnswer(body.query, v, head, root, this.tree()) ?? { errors: [{ message: "unknown query" }] }, { "x-ratelimit-remaining": "4999" });
  }

  /** Nested trees from the flat map, as GitHub returns them. */
  private tree(): TreeNode[] {
    const root: TreeNode[] = [...this.extra];
    for (const [path, file] of this.files) {
      const parts = path.split("/");
      let level = root;
      for (const dir of parts.slice(0, -1)) {
        let node = level.find((n) => n.name === dir && n.type === "tree");
        if (!node) {
          node = { name: dir, type: "tree", mode: 0o40000, object: { entries: [] } };
          level.push(node);
        }
        level = node.object!.entries!;
      }
      level.push({
        name: parts.at(-1)!,
        type: "blob",
        mode: file.symlink ? 0o120000 : 0o100644,
        object: {
          oid: file.sha,
          text: file.binary ? null : file.content,
          byteSize: file.content.length,
          isBinary: file.binary === true,
          isTruncated: false,
        },
      });
    }
    return root;
  }
}

function makeStore(fake: FakeGitHub, extra: Partial<ConstructorParameters<typeof GitHubStore>[0]> = {}) {
  const sleeps: number[] = [];
  let clock = 1_800_000_000_000;
  const store = new GitHubStore({
    owner: "octo-org",
    repo: "memory",
    token: TOKEN,
    fetch: fake.fetch,
    apiBase: API,
    userAgent: "mcp-commonplace-test",
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra,
  });
  return { store, sleeps, advance: (ms: number) => (clock += ms) };
}

async function caught(p: Promise<unknown>): Promise<MemoryError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(MemoryError);
    return err as MemoryError;
  }
  throw new Error("expected a rejection");
}

function expectNoToken(err: MemoryError): void {
  const everything = JSON.stringify({ message: err.message, hint: err.hint, details: err.details, stack: err.stack });
  expect(everything).not.toContain(TOKEN);
}

const UNICODE = "- [stated] naïve café, Zürich, 東京 \u{1F98A}\u{1F44D}\u{1F3FD} and \u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\n";

describe("base64 helpers", () => {
  it("round trips UTF-8 including emoji and agrees with Buffer", () => {
    const b64 = utf8ToBase64(UNICODE);
    expect(b64).toBe(Buffer.from(UNICODE, "utf8").toString("base64"));
    expect(base64ToUtf8(b64)).toBe(UNICODE);
    expect(base64ToUtf8(b64.replace(/(.{10})/g, "$1\n"))).toBe(UNICODE);
    const big = "é".repeat(100_000);
    expect(base64ToUtf8(utf8ToBase64(big))).toBe(big);
  });
});

describe("GitHubStore.get", () => {
  it("sends the documented headers and decodes UTF-8 content", async () => {
    const fake = new FakeGitHub();
    await fake.seed({ "topics/café-notes.md": UNICODE });
    const { store } = makeStore(fake);
    const file = await store.get("topics/café-notes.md");
    expect(file).toEqual({ path: "topics/café-notes.md", content: UNICODE, version: await gitBlobSha(UNICODE) });
    const req = fake.requests[0]!;
    expect(req.method).toBe("GET");
    expect(req.url).toBe(`${API}/repos/octo-org/memory/contents/topics/caf%C3%A9-notes.md?ref=main`);
    expect(req.headers).toMatchObject({
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "mcp-commonplace-test",
    });
  });

  it("returns null for a missing file", async () => {
    const fake = new FakeGitHub();
    const { store } = makeStore(fake);
    expect(await store.get("topics/none.md")).toBeNull();
  });

  it("encodes each path segment and the branch", async () => {
    const fake = new FakeGitHub();
    const { store } = makeStore(fake, { branch: "memory/live" });
    // This GitHub only has main.
    await expect(store.get("topics/a b#c?.md")).rejects.toThrow('no branch "memory/live"');
    expect(fake.requests[0]!.url).toBe(`${API}/repos/octo-org/memory/contents/topics/a%20b%23c%3F.md?ref=memory%2Flive`);
  });

  it("falls back to the raw media type for files over 1 MB and computes the blob sha", async () => {
    const fake = new FakeGitHub();
    fake.largeThreshold = 10;
    const content = "- [stated] a long file with ü\n".repeat(5);
    await fake.seed({ "topics/big.md": content });
    const { store } = makeStore(fake);
    const file = await store.get("topics/big.md");
    expect(file?.content).toBe(content);
    expect(file?.version).toBe(await gitBlobSha(content));
    expect(fake.requests.map((r) => r.headers.Accept)).toEqual([
      "application/vnd.github+json",
      "application/vnd.github.raw+json",
    ]);
  });

  it.each(["../secrets.md", "/etc/passwd", "topics\\x.md", "topics/../../x.md", "topics//x.md", "", "topics/a\nb.md"])(
    "rejects %j with INVALID_PATH before any request",
    async (bad) => {
      const fake = new FakeGitHub();
      const { store } = makeStore(fake);
      expect((await caught(store.get(bad))).code).toBe("INVALID_PATH");
      expect((await caught(store.put(bad, "x", null, info))).code).toBe("INVALID_PATH");
      expect((await caught(store.delete(bad, "abc", info))).code).toBe("INVALID_PATH");
      expect(fake.requests).toHaveLength(0);
    },
  );
});

describe("GitHubStore.put and delete", () => {
  it("creates a file with base64 UTF-8 content, branch and commit trailers", async () => {
    const fake = new FakeGitHub();
    const { store } = makeStore(fake, { author: { name: "Memory Bot", email: "memory-bot@example.test" } });
    const saved = await store.put("topics/agent-lessons.md", UNICODE, null, info);
    expect(saved).toEqual({ path: "topics/agent-lessons.md", content: UNICODE, version: await gitBlobSha(UNICODE) });

    expect(fake.requests).toHaveLength(1);
    const req = fake.requests[0]!;
    expect(req.method).toBe("PUT");
    expect(req.url).toBe(`${API}/repos/octo-org/memory/contents/topics/agent-lessons.md`);
    expect(req.headers["Content-Type"]).toBe("application/json");
    const body = req.body as Record<string, unknown>;
    expect(body.sha).toBeUndefined();
    expect(body.branch).toBe("main");
    expect(Buffer.from(body.content as string, "base64").toString("utf8")).toBe(UNICODE);
    expect(body.message).toBe(
      "memory: memory_append topics/agent-lessons.md\n\n" +
        "Memory-Client: claude-work\nMemory-User: octocat\nMemory-Tool: memory_append\nMemory-Client-Info: Claude Desktop\n",
    );
    expect(body.author).toEqual({ name: "Memory Bot", email: "memory-bot@example.test" });
    expect(body.committer).toEqual({ name: "Memory Bot", email: "memory-bot@example.test" });
    expect(fake.files.get("topics/agent-lessons.md")?.content).toBe(UNICODE);
  });

  it("omits author and committer when none is configured", async () => {
    const fake = new FakeGitHub();
    const { store } = makeStore(fake);
    await store.put("topics/a.md", "x\n", null, info);
    const body = fake.requests[0]!.body as Record<string, unknown>;
    expect("author" in body).toBe(false);
    expect("committer" in body).toBe(false);
  });

  it("updates with the expected sha in a single request and no prior read", async () => {
    const fake = new FakeGitHub();
    await fake.seed({ "topics/a.md": "old\n" });
    const { store } = makeStore(fake);
    const v = await gitBlobSha("old\n");
    const saved = await store.put("topics/a.md", "new\n", v, { ...info, tool: "memory_write" });
    expect(saved.version).toBe(await gitBlobSha("new\n"));
    expect(fake.requests.map((r) => r.method)).toEqual(["PUT"]);
    expect((fake.requests[0]!.body as { sha: string }).sha).toBe(v);
    expect(fake.commits[0]!.message.split("\n")[0]).toBe("memory: memory_write topics/a.md");
  });

  it("maps an existing file on create to ALREADY_EXISTS with the current version", async () => {
    const fake = new FakeGitHub();
    await fake.seed({ "topics/a.md": "there\n" });
    const { store } = makeStore(fake);
    const err = await caught(store.put("topics/a.md", "x\n", null, info));
    expect(err.code).toBe("ALREADY_EXISTS");
    expect(err.details).toEqual({ current: await gitBlobSha("there\n") });
    expect(fake.requests.map((r) => r.method)).toEqual(["PUT", "GET"]);
  });

  it("maps a stale sha to VERSION_CONFLICT with the current version", async () => {
    const fake = new FakeGitHub();
    await fake.seed({ "topics/a.md": "theirs\n" });
    const { store } = makeStore(fake);
    const err = await caught(store.put("topics/a.md", "mine\n", await gitBlobSha("mine-before\n"), info));
    expect(err.code).toBe("VERSION_CONFLICT");
    expect(err.details).toEqual({ current: await gitBlobSha("theirs\n") });
    expect(fake.files.get("topics/a.md")?.content).toBe("theirs\n");
  });

  it("maps an update of a missing file to NOT_FOUND", async () => {
    const fake = new FakeGitHub();
    const { store } = makeStore(fake);
    expect((await caught(store.put("topics/gone.md", "x\n", "0".repeat(40), info))).code).toBe("NOT_FOUND");
  });

  it("deletes with sha and message, and maps conflicts and missing files", async () => {
    const fake = new FakeGitHub();
    await fake.seed({ "people/ada.md": "a\n", "people/bob.md": "b\n" });
    const { store } = makeStore(fake);
    await store.delete("people/ada.md", await gitBlobSha("a\n"), { ...info, tool: "memory_delete" });
    const req = fake.requests[0]!;
    expect(req.method).toBe("DELETE");
    expect(req.url).toBe(`${API}/repos/octo-org/memory/contents/people/ada.md`);
    expect(req.body).toMatchObject({ sha: await gitBlobSha("a\n"), branch: "main" });
    expect((req.body as { message: string }).message).toContain("Memory-Tool: memory_delete");
    expect(fake.files.has("people/ada.md")).toBe(false);

    const conflictErr = await caught(store.delete("people/bob.md", "f".repeat(40), info));
    expect(conflictErr.code).toBe("VERSION_CONFLICT");
    expect(conflictErr.details).toEqual({ current: await gitBlobSha("b\n") });
    expect((await caught(store.delete("people/ada.md", "f".repeat(40), info))).code).toBe("NOT_FOUND");
  });

  it("treats a retried write whose first attempt landed as a success", async () => {
    const fake = new FakeGitHub();
    await fake.seed({ "topics/a.md": "v1\n" });
    const { store } = makeStore(fake);
    fake.loseNextWriteResponse = true;
    const saved = await store.put("topics/a.md", "v2\n", await gitBlobSha("v1\n"), info);
    expect(saved.version).toBe(await gitBlobSha("v2\n"));
    expect(fake.commits).toHaveLength(1);

    fake.loseNextWriteResponse = true;
    await store.delete("topics/a.md", saved.version, info);
    expect(fake.files.has("topics/a.md")).toBe(false);
  });
});

describe("GitHubStore errors", () => {
  it("maps 401 to UPSTREAM_ERROR with a permissions hint and never leaks the token", async () => {
    const fake = new FakeGitHub();
    fake.queued.push(() => json(401, { message: `Bad credentials for ${TOKEN}` }));
    const { store } = makeStore(fake);
    const err = await caught(store.get("topics/a.md"));
    expect(err.code).toBe("UPSTREAM_ERROR");
    expect(err.hint).toMatch(/Contents permission/);
    expect(err.hint).toMatch(/repository access/);
    expect(err.message).toContain("[redacted]");
    expectNoToken(err);
  });

  it("maps 403 without rate limit headers to UPSTREAM_ERROR", async () => {
    const fake = new FakeGitHub();
    fake.queued.push(() => json(403, { message: `Resource not accessible by personal access token ${TOKEN}` }));
    const { store } = makeStore(fake);
    const err = await caught(store.put("topics/a.md", "x\n", null, info));
    expect(err.code).toBe("UPSTREAM_ERROR");
    expect(err.hint).toMatch(/Contents permission/);
    expectNoToken(err);
  });

  it("maps a 403 with x-ratelimit-remaining 0 to RATE_LIMITED with the reset time", async () => {
    const fake = new FakeGitHub();
    const { store } = makeStore(fake);
    const reset = Math.floor(1_800_000_000_000 / 1000) + 120;
    fake.queued.push(() =>
      json(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }),
    );
    const err = await caught(store.get("topics/a.md"));
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.details).toEqual({ retryAfterSeconds: 120, resetAt: new Date(reset * 1000).toISOString() });
  });

  it("maps a 429 with retry-after to RATE_LIMITED", async () => {
    const fake = new FakeGitHub();
    const { store } = makeStore(fake);
    fake.queued.push(() => json(429, { message: "You have exceeded a secondary rate limit" }, { "retry-after": "30" }));
    const err = await caught(store.put("topics/a.md", "x\n", null, info));
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.details).toEqual({ retryAfterSeconds: 30 });
  });

  it("retries 5xx twice with backoff, then succeeds", async () => {
    const fake = new FakeGitHub();
    await fake.seed({ "topics/a.md": "ok\n" });
    const { store, sleeps } = makeStore(fake, { retryBaseMs: 100 });
    fake.queued.push(() => json(502, {}), () => json(503, {}));
    expect((await store.get("topics/a.md"))?.content).toBe("ok\n");
    expect(sleeps).toEqual([100, 200]);
    expect(fake.requests).toHaveLength(3);
  });

  it("gives up after two retries with UPSTREAM_ERROR", async () => {
    const fake = new FakeGitHub();
    const { store, sleeps } = makeStore(fake);
    fake.queued.push(() => json(500, {}), () => json(500, {}), () => json(500, {}), () => json(200, {}));
    const err = await caught(store.get("topics/a.md"));
    expect(err.code).toBe("UPSTREAM_ERROR");
    expect(err.details).toEqual({ status: 500 });
    expect(sleeps).toHaveLength(2);
    expect(fake.requests).toHaveLength(3);
  });

  it("maps network failures to UPSTREAM_ERROR without the token", async () => {
    const { store } = makeStore(new FakeGitHub(), {
      fetch: async () => {
        throw new TypeError(`fetch failed: connect ECONNREFUSED (Authorization: Bearer ${TOKEN})`);
      },
    });
    const err = await caught(store.snapshot());
    expect(err.code).toBe("UPSTREAM_ERROR");
    expectNoToken(err);
  });

  it("never puts the token in any error across the error paths", async () => {
    const fake = new FakeGitHub();
    const { store } = makeStore(fake);
    const echo = () => json(400, { message: `token ${TOKEN} rejected` });
    const errs: MemoryError[] = [];
    fake.queued.push(echo);
    errs.push(await caught(store.get("topics/a.md")));
    fake.queued.push(echo);
    errs.push(await caught(store.put("topics/a.md", "x\n", null, info)));
    fake.queued.push(() => json(422, { message: `Validation failed ${TOKEN}` }));
    errs.push(await caught(store.put("topics/a.md", "x\n", null, info)));
    fake.queued.push(() => json(200, { data: null, errors: [{ type: "INTERNAL", message: `boom ${TOKEN}` }] }));
    errs.push(await caught(store.snapshot()));
    for (const err of errs) expectNoToken(err);
  });
});

describe("GitHubStore.snapshot", () => {
  async function seeded() {
    const fake = new FakeGitHub();
    await fake.seed({
      "profile.md": "- [stated] I like tea.\n",
      "areas/snoozly.md": UNICODE,
      "projects/demo/areas/deep.md": "- [stated] four levels deep\n",
      "evals/handbacks/2026-12.jsonl": "{}\n",
      "assets/logo.png": "binary",
      "links/alias.md": "target.md",
      ".github/workflows/ci.yml": "on: push\n",
    });
    fake.files.get("assets/logo.png")!.binary = true;
    fake.files.get("links/alias.md")!.symlink = true;
    return fake;
  }

  it("uses one GraphQL request with variables and flattens nested trees", async () => {
    const fake = await seeded();
    const { store } = makeStore(fake, { branch: "live" });
    // The fake only finds a folder when its expression matches the branch.
    const snap = await store.snapshot();
    expect(fake.requests).toHaveLength(1);
    const req = fake.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe(`${API}/graphql`);
    const body = req.body as { query: string; variables: Record<string, string> };
    expect(body.query).toBe(SNAPSHOT_QUERY);
    expect(body.variables).toEqual({
      owner: "octo-org",
      name: "memory",
      qualifiedName: "refs/heads/live",
      ...Object.fromEntries(["areas", "people", "topics", "projects", "docs", "files"].map((r) => [r, `refs/heads/live:${r}`])),
    });
    for (const literal of ["octo-org", "memory", "live"]) expect(body.query).not.toContain(literal);
    expect(body.query).toContain("$owner");
    expect(body.query).toContain("$areas");
    expect(JSON.stringify(body)).not.toContain("evals");
    expect(snap.head).toBe(fake.headSha);
    expect(snap.files.map((f) => f.path)).toEqual(["areas/snoozly.md", "profile.md", "projects/demo/areas/deep.md"]);
    const snoozly = snap.files.find((f) => f.path === "areas/snoozly.md")!;
    expect(snoozly.content).toBe(UNICODE);
    expect(snoozly.version).toBe(await gitBlobSha(UNICODE));
  });

  it("nests the query deep enough for five-segment paths (project document parts)", () => {
    // The root, then four levels below each of the six memory folders.
    expect(SNAPSHOT_QUERY.match(/\.\.\. on Tree/g)).toHaveLength(6 * 4);
    expect(FULL_SNAPSHOT_QUERY.match(/\.\.\. on Tree/g)).toHaveLength(4);
  });

  it("downloads nothing from evals/, so saves do not slow later reads", async () => {
    const fake = await seeded();
    let bytes = 0;
    const original = fake.fetch;
    fake.fetch = async (input, init) => {
      const res = await original(input, init);
      bytes += (await res.clone().text()).length;
      return res;
    };
    const { store } = makeStore(fake, { cacheTtlMs: 0 });
    const size = async (): Promise<number> => {
      bytes = 0;
      await store.snapshot();
      return bytes;
    };
    const before = await size();
    expect(before).toBeGreaterThan(500);
    await fake.seed(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`evals/saves/2026-12/sv_2026-12-09_${String(i).padStart(8, "0")}.json`, "x".repeat(4000)])));
    expect(Math.abs((await size()) - before)).toBeLessThan(50);
  });

  it("never pairs a head with folders of another commit: it reads again when the branch moved in between", async () => {
    const fake = await seeded();
    const { store } = makeStore(fake, { cacheTtlMs: 0 });
    const sha = await gitBlobSha("- [stated] newer\n");
    fake.between = () => {
      fake.files.set("areas/snoozly.md", { content: "- [stated] newer\n", sha });
      fake.headSha = "head-2";
    };
    const snap = await store.snapshot();
    expect(fake.requests).toHaveLength(2);
    expect(snap.head).toBe("head-2");
    expect(snap.files.find((f) => f.path === "areas/snoozly.md")!.content).toBe("- [stated] newer\n");

    // Moving during every read ends in an error, not in a mixed snapshot.
    let n = 0;
    const move = (): void => {
      fake.files.set("areas/snoozly.md", { content: `- [stated] ${++n}\n`, sha: `s${n}` });
      fake.between = move;
    };
    fake.requests.length = 0;
    fake.between = move;
    expect((await caught(store.snapshot())).code).toBe("UPSTREAM_ERROR");
    expect(fake.requests).toHaveLength(3);
  });

  it("reads the branch, not a tag of the same name", async () => {
    const fake = await seeded();
    const tagged: TreeNode[] = [{ name: "areas", type: "tree", mode: 0o040000, object: { entries: [] } }];
    const answer = fake.fetch;
    // Git resolves a short name to the tag first: only refs/heads/<name> is always the branch.
    fake.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body)) as { variables: Record<string, string> };
      const res = (await (await answer(input, init)).json()) as { data: { repository: Record<string, unknown> } };
      for (const [k, v] of Object.entries(body.variables)) if (v.startsWith("main:")) res.data.repository[k] = k === "areas" ? { oid: "tag", entries: tagged[0]!.object!.entries } : null;
      return json(200, res);
    };
    const { store } = makeStore(fake, { branch: "main" });
    expect((await store.snapshot()).files.map((f) => f.path)).toEqual(["areas/snoozly.md", "profile.md", "projects/demo/areas/deep.md"]);
    expect(fake.requests).toHaveLength(1);
  });

  it("skips a memory folder that is a submodule or a symbolic link, and leaves out folders it does not know", async () => {
    const fake = await seeded();
    fake.extra = [
      { name: "topics", type: "commit", mode: 0o160000, oid: "sub", object: null },
      { name: "people", type: "blob", mode: 0o120000, object: { oid: "link", text: "areas", byteSize: 5, isBinary: false, isTruncated: false } },
    ];
    await fake.seed({ "archive/old.md": "- [stated] old\n" });
    const { store } = makeStore(fake);
    expect((await store.snapshot()).files.map((f) => f.path)).toEqual(["areas/snoozly.md", "profile.md", "projects/demo/areas/deep.md"]);
    expect(fake.requests).toHaveLength(1);
    expect((await store.snapshot({ includeEvals: true })).files.map((f) => f.path)).toContain("archive/old.md");
  });

  it("includes evals only when asked, cached separately", async () => {
    const fake = await seeded();
    const { store } = makeStore(fake);
    expect((await store.snapshot()).files.some((f) => f.path.startsWith("evals/"))).toBe(false);
    const withEvals = await store.snapshot({ includeEvals: true });
    expect(withEvals.files.map((f) => f.path)).toContain("evals/handbacks/2026-12.jsonl");
    expect(fake.requests).toHaveLength(2);
  });

  it("caches for the TTL and drops the cache after a write or delete", async () => {
    const fake = await seeded();
    const { store, advance } = makeStore(fake, { cacheTtlMs: 30_000 });
    await store.snapshot();
    const again = await store.snapshot();
    again.files.length = 0; // Mutating a result must not corrupt the cache.
    expect((await store.snapshot()).files).toHaveLength(3);
    expect(fake.requests).toHaveLength(1);

    await store.put("topics/new.md", "- [stated] new\n", null, info);
    const afterPut = await store.snapshot();
    expect(afterPut.files.map((f) => f.path)).toContain("topics/new.md");
    expect(fake.requests.filter((r) => r.url.endsWith("/graphql"))).toHaveLength(2);

    await store.delete("topics/new.md", afterPut.files.find((f) => f.path === "topics/new.md")!.version, info);
    expect((await store.snapshot()).files.map((f) => f.path)).not.toContain("topics/new.md");
    expect(fake.requests.filter((r) => r.url.endsWith("/graphql"))).toHaveLength(3);

    advance(29_999);
    await store.snapshot();
    expect(fake.requests.filter((r) => r.url.endsWith("/graphql"))).toHaveLength(3);
    advance(1);
    await store.snapshot();
    expect(fake.requests.filter((r) => r.url.endsWith("/graphql"))).toHaveLength(4);
  });

  it("reads again when a fresh snapshot is asked for, and caches that one", async () => {
    const fake = await seeded();
    const { store } = makeStore(fake, { cacheTtlMs: 30_000 });
    await store.snapshot();
    // Another isolate writes: this store's cache does not know.
    await makeStore(fake).store.put("topics/new.md", "- [stated] new\n", null, info);
    expect((await store.snapshot()).files.map((f) => f.path)).not.toContain("topics/new.md");
    expect((await store.snapshot({ fresh: true })).files.map((f) => f.path)).toContain("topics/new.md");
    expect((await store.snapshot()).files.map((f) => f.path)).toContain("topics/new.md");
  });

  it("does not cache a snapshot that was in flight during a write", async () => {
    const fake = await seeded();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = fake.fetch;
    fake.fetch = async (input, init) => {
      if (String(input).endsWith("/graphql") && fake.requests.length === 0) {
        const res = await original(input, init);
        await gate;
        return res;
      }
      return original(input, init);
    };
    const { store: gated } = makeStore(fake);
    const pending = gated.snapshot();
    await gated.put("topics/late.md", "- [stated] late\n", null, info);
    release();
    expect((await pending).files.map((f) => f.path)).not.toContain("topics/late.md");
    expect((await gated.snapshot()).files.map((f) => f.path)).toContain("topics/late.md");
  });

  it("re-reads truncated blobs over REST", async () => {
    const fake = await seeded();
    const { store } = makeStore(fake);
    fake.graphqlOverride = (vars, query) =>
      json(
        200,
        snapshotAnswer(query, vars, "abc", [
          { name: "profile.md", type: "blob", mode: 0o100644, object: { oid: "x", text: "- [stated] I li", byteSize: 99, isBinary: false, isTruncated: true } },
        ]),
      );
    const snap = await store.snapshot();
    expect(snap.files).toEqual([
      { path: "profile.md", content: "- [stated] I like tea.\n", version: await gitBlobSha("- [stated] I like tea.\n") },
    ]);
  });

  it("re-reads truncated blobs only at memory paths, never other files (security review)", async () => {
    const fake = await seeded();
    await fake.seed({ "archive/big.txt": "x".repeat(10), "evals/handbacks/2026-11.jsonl": "{}\n" });
    const { store } = makeStore(fake);
    const truncated = (name: string) => ({
      name,
      type: "blob",
      mode: 0o100644,
      object: { oid: "x", text: "partial", byteSize: 999_999, isBinary: false, isTruncated: true },
    });
    fake.graphqlOverride = (vars, query) =>
      json(
        200,
        snapshotAnswer(query, vars, "abc", [
          truncated("profile.md"),
          truncated("README.md"),
          { name: "areas", type: "tree", mode: 0o040000, object: { entries: [truncated("snoozly.md"), truncated("notes.txt")] } },
          { name: "archive", type: "tree", mode: 0o040000, object: { entries: [truncated("big.txt")] } },
          { name: "evals", type: "tree", mode: 0o040000, object: { entries: [{ name: "handbacks", type: "tree", mode: 0o040000, object: { entries: [truncated("2026-11.jsonl")] } }] } },
        ]),
      );
    fake.requests.length = 0;
    const snap = await store.snapshot();
    const gets = fake.requests.filter((r) => r.method === "GET").map((r) => new URL(r.url).pathname);
    expect(gets.sort()).toEqual(["/repos/octo-org/memory/contents/areas/snoozly.md", "/repos/octo-org/memory/contents/profile.md"]);
    expect(snap.files.map((f) => f.path)).toEqual(["areas/snoozly.md", "profile.md"]);

    // With includeEvals, eval logs are re-read too.
    fake.requests.length = 0;
    const withEvals = await store.snapshot({ includeEvals: true });
    expect(withEvals.files.map((f) => f.path)).toEqual(["areas/snoozly.md", "evals/handbacks/2026-11.jsonl", "profile.md"]);
  });

  it("returns an empty snapshot while the repository has no commits, so no branch either", async () => {
    const fake = new FakeGitHub();
    fake.graphqlOverride = () => json(200, { data: { repository: { isEmpty: true, ref: null, object: null } } });
    const { store } = makeStore(fake);
    expect(await store.snapshot()).toEqual({ head: "", files: [] });
  });

  it("maps a missing repository to UPSTREAM_ERROR with the access hint", async () => {
    const fake = new FakeGitHub();
    const { store } = makeStore(fake, { repo: "other" });
    const err = await caught(store.snapshot());
    expect(err.code).toBe("UPSTREAM_ERROR");
    expect(err.hint).toMatch(/Contents permission/);
  });

  it("maps GraphQL rate limit errors to RATE_LIMITED", async () => {
    const fake = new FakeGitHub();
    const reset = Math.floor(1_800_000_000_000 / 1000) + 60;
    fake.graphqlOverride = () =>
      json(
        200,
        { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
        { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
      );
    const { store } = makeStore(fake);
    const err = await caught(store.snapshot());
    expect(err.code).toBe("RATE_LIMITED");
    expect(err.details).toMatchObject({ retryAfterSeconds: 60 });
  });
});
