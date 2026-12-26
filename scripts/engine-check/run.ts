// Runs the whole server inside real workerd, with Cloudflare's local Durable Object, D1, KV and R2, against a stand-in
// GitHub and an invented memory of 78 files (about 840 KB): no Cloudflare account, no network, nothing left behind.
//   node scripts/engine-check/run.ts
// It signs two people in through the real OAuth pages, calls every tool over MCP, and compares the server with the
// memory object to the server without it. Prints one line per check and exits 1 if any fails.
// Not covered: Cloudflare's CPU limits, which local workerd does not enforce.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TOOLS } from "../../src/core/tools.ts";
import { bigMemory } from "../../tests/big-memory.ts";
import { fakeGitHub, type FakeGitHub } from "./github.ts";

const REPO = resolve(import.meta.dirname, "../..");
const ORIGIN = "https://memory.snoozly.example";
const RESOURCE = `${ORIGIN}/mcp`;
const FORGED = encodeURIComponent(JSON.stringify({ kind: "mcp", props: { githubId: "1002", login: "person-1002", client: "forged" } }));
let failed = 0;
let passed = 0;

function check(name: string, ok: boolean, detail: unknown = ""): void {
  if (ok) passed++;
  else failed++;
  process.stdout.write(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(detail)?.slice(0, 600)}`}\n`);
}
const same = (name: string, a: unknown, b: unknown): void => check(name, JSON.stringify(a) === JSON.stringify(b), { a, b });

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });
}

type Answer = Record<string, unknown> & { isError?: boolean; content?: { text: string }[]; structuredContent?: Record<string, unknown> };

class Server {
  readonly base: string;
  readonly github: FakeGitHub;
  readonly #stop: () => Promise<void>;
  #ids = 0;

  constructor(base: string, github: FakeGitHub, stop: () => Promise<void>) {
    this.base = base;
    this.github = github;
    this.#stop = stop;
  }

  async stop(): Promise<void> {
    await this.#stop();
    await this.github.close();
  }

  fetch(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(this.base + path, { redirect: "manual", ...init });
  }

  /** The whole sign-in, as a client and a browser go through it. */
  async signIn(user: number): Promise<string> {
    const jar = new Map<string, string>();
    const browse = async (path: string, init: RequestInit = {}): Promise<Response> => {
      const res = await this.fetch(path, { ...init, headers: { ...(init.headers as Record<string, string>), Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
      for (const c of res.headers.getSetCookie()) {
        const [, k, v] = /^([^=]+)=([^;]*)/.exec(c) as unknown as [string, string, string];
        jar.set(k, v);
      }
      return res;
    };
    const redirect_uri = "http://localhost:9999/cb";
    const client = (await (
      await this.fetch("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Check", redirect_uris: [redirect_uri], token_endpoint_auth_method: "none" }) })
    ).json()) as { client_id: string };
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code", client_id: client.client_id, redirect_uri, scope: "memory", state: "s", resource: RESOURCE,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    });
    const page = await (await browse(`/authorize?${query}`)).text();
    const handle = /name="handle" value="([^"]+)"/.exec(page)?.[1] ?? "";
    const toGitHub = await browse("/authorize", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN }, body: new URLSearchParams({ handle, label: `check-${user}`, decision: "approve" }).toString() });
    const state = new URL(toGitHub.headers.get("Location") ?? "http://none").searchParams.get("state") ?? "";
    const back = await browse(`/callback?${new URLSearchParams({ code: `user-${user}`, state })}`);
    const code = new URL(back.headers.get("Location") ?? "http://none").searchParams.get("code") ?? "";
    const token = (await (
      await this.fetch("/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri, client_id: client.client_id, code_verifier: verifier, resource: RESOURCE }).toString() })
    ).json()) as { access_token?: string };
    if (!token.access_token) throw new Error(`sign-in of ${user} failed: ${JSON.stringify(token)}`);
    return token.access_token;
  }

  post(token: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
    return this.fetch("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25", Authorization: `Bearer ${token}`, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  }

  async rpc(token: string, method: string, params: unknown = {}, headers: Record<string, string> = {}): Promise<Answer> {
    const res = await this.post(token, { jsonrpc: "2.0", id: ++this.#ids, method, params }, headers);
    const text = await res.text();
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    const doc = JSON.parse(line ? line.slice(6) : text) as { result?: Answer; error?: unknown };
    return doc.result ?? { isError: true, content: [{ text: JSON.stringify({ status: res.status, ...doc }) }] };
  }

  async tool(token: string, name: string, args: unknown, headers: Record<string, string> = {}): Promise<{ ok: boolean; text: string; data: Record<string, unknown> }> {
    const r = await this.rpc(token, "tools/call", { name, arguments: args }, headers);
    return { ok: r.isError !== true, text: r.content?.[0]?.text ?? "", data: r.structuredContent ?? {} };
  }

  async object(what: "boot" | "abort"): Promise<{ started?: string; requests?: number }> {
    return (await (await this.fetch(`/__check/${what}`)).json().catch(() => ({}))) as { started?: string; requests?: number };
  }
}

async function start(name: string, object: "on" | "off" | "missing"): Promise<Server> {
  const github = await fakeGitHub(bigMemory());
  const dir = await mkdtemp(join(tmpdir(), "engine-check-"));
  const port = await freePort();
  const config = {
    name: "engine-check",
    main: join(REPO, "scripts/engine-check/worker.ts"),
    compatibility_date: "2026-12-01",
    compatibility_flags: ["nodejs_compat"],
    vars: {
      FAKE_GITHUB: github.base,
      MCP_RESOURCE: RESOURCE,
      ALLOWED_GITHUB_IDS: "1001,1002",
      MEMORY_REPO: "snoozly/memory",
      DASHBOARD_ORIGINS: "https://dash.snoozly.example",
      // Made up at run time; nothing here is a real credential or leaves this machine.
      GITHUB_CLIENT_ID: "engine-check",
      GITHUB_CLIENT_SECRET: randomBytes(16).toString("hex"),
      MEMORY_GITHUB_TOKEN: randomBytes(16).toString("hex"),
      FILE_URL_SECRET: randomBytes(36).toString("base64"),
      ...(object === "off" ? { USE_MEMORY_ENGINE: "off" } : {}),
    },
    kv_namespaces: [{ binding: "OAUTH_KV", id: "local" }],
    d1_databases: [{ binding: "RUNS_DB", database_name: "runs", database_id: "local" }],
    r2_buckets: [{ binding: "FILES", bucket_name: "local" }],
    ...(object === "missing" ? {} : { durable_objects: { bindings: [{ name: "MEMORY_ENGINE", class_name: "MemoryEngine" }] }, migrations: [{ tag: "v1", new_sqlite_classes: ["MemoryEngine"] }] }),
  };
  await writeFile(join(dir, "wrangler.json"), JSON.stringify(config));
  const args = [join(REPO, "node_modules/wrangler/bin/wrangler.js"), "dev", "-c", join(dir, "wrangler.json"), "--local", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", join(dir, "state")];
  const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  const keep = (d: Buffer): void => void (log = (log + d.toString()).slice(-4000));
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.pid) {
      const gone = new Promise((r) => child.once("exit", r));
      try {
        process.kill(-child.pid, "SIGTERM"); // wrangler and the workerd it started, nothing else
      } catch {
        // Already gone.
      }
      await gone;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (failed > 0 && process.env.ENGINE_CHECK_LOG) process.stdout.write(`${log}\n`);
  };
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 240 && child.exitCode === null; i++) {
    if ((await fetch(`${base}/`).catch(() => null))?.ok) {
      process.stdout.write(`\n${name} (workerd on ${base})\n`);
      return new Server(base, github, stop);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  await stop();
  throw new Error(`wrangler dev did not start:\n${log}`);
}

/** Status, body and the headers clients act on, for requests that are refused or odd. The same with and without the object. */
async function edges(s: Server, token: string): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const auth = { Authorization: `Bearer ${token}` };
  const note = async (name: string, res: Response, body = true): Promise<void> => {
    const keep = ["www-authenticate", "content-type", "cache-control", "allow", "vary", "access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers", "access-control-expose-headers"];
    const headers = Object.fromEntries(keep.map((h) => [h, res.headers.get(h)]).filter(([, v]) => v !== null));
    const text = await res.text();
    out[name] = { status: res.status, headers, body: body ? text.slice(0, 400) : text.length > 0 };
  };
  const dash = { Origin: "https://dash.snoozly.example" };
  await note("no token", await s.fetch("/mcp", { method: "POST", body: "{}" }));
  await note("bad token", await s.post("nope", list));
  await note("GET", await s.fetch("/mcp", { headers: { ...auth, Accept: "text/event-stream" } }));
  await note("DELETE", await s.fetch("/mcp", { method: "DELETE", headers: auth }));
  await note("OPTIONS", await s.fetch("/mcp", { method: "OPTIONS", headers: { Origin: "https://claude.ai", "Access-Control-Request-Method": "POST" } }));
  await note("a path under /mcp", await s.fetch("/mcp/x", { method: "POST", headers: auth, body: "{}" }));
  await note("a foreign origin", await s.post(token, list, { Origin: "https://evil.example" }));
  await note("a foreign host", await s.post(token, list, { "X-Check-Host": "evil.example" }));
  await note("bad JSON", await s.post(token, "{"));
  await note("a wrong content type", await s.post(token, list, { "Content-Type": "text/plain" }));
  await note("a notification", await s.post(token, { jsonrpc: "2.0", method: "notifications/initialized" }));
  // The server answers before it has read it all, and the connection may close before that answer arrives: ask again.
  const big = JSON.stringify({ ...list, params: { x: "a".repeat(6_000_000) } });
  for (let i = 0; i < 5 && out["a body of 6 MB"] === undefined; i++) {
    const res = await s.post(token, big).catch(() => null);
    if (res) out["a body of 6 MB"] = res.status;
    await res?.body?.cancel().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 200));
  }
  await note("tools/list as SSE or JSON", await s.post(token, list), false);
  await note("runs without a token", await s.fetch("/api/runs", { headers: dash }));
  await note("runs", await s.fetch("/api/runs?limit=1", { headers: { ...auth, ...dash } }), false);
  await note("runs, bad query", await s.fetch("/api/runs?limit=x", { headers: { ...auth, ...dash } }));
  await note("runs, unknown id", await s.fetch("/api/runs/nope", { headers: { ...auth, ...dash } }));
  await note("runs, unknown path", await s.fetch("/api/other", { headers: auth }));
  await note("runs, preflight", await s.fetch("/api/runs", { method: "OPTIONS", headers: dash }));
  await note("runs, POST", await s.fetch("/api/runs", { method: "POST", headers: auth }));
  await note("file, unsigned upload", await s.fetch("/files/upload/abc.def", { method: "PUT", body: "x" }));
  await note("file, unknown path", await s.fetch("/files/x"));
  return out;
}

/** Every tool the server lists, once each at least, in an order that makes sense. Returns what the read-only ones said. */
async function everyTool(s: Server, token: string): Promise<{ reads: Record<string, string>; used: Set<string> }> {
  const used = new Set<string>();
  const reads: Record<string, string> = {};
  const call = async (name: string, args: unknown, read = false): Promise<Record<string, unknown>> => {
    used.add(name);
    const r = await s.tool(token, name, args);
    check(name, r.ok, r.text);
    if (read) reads[`${name} ${JSON.stringify(args)}`] = r.text;
    return r.data;
  };
  const version = (path: string): string => {
    const text = s.github.files.get(path) ?? "";
    return createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
  };
  await call("memory_list", {}, true);
  await call("memory_read", { path: "preferences.md" }, true);
  await call("memory_search", { query: "warehouse contract in Leeds" }, true);
  await call("memory_write", { path: "topics/check.md", content: "---\nname: Check\ndescription: Notes the check made\n---\n- [stated] The Hull stand is number 12. <!-- key:stand.number -->\n" });
  await call("memory_append", { path: "topics/check.md", lines: ["[stated] The Cork stand is number 30."] });
  await call("memory_str_replace", { path: "topics/check.md", old: "number 30", new: "number 31", version: version("topics/check.md") });
  await call("memory_supersede", { path: "topics/check.md", key: "stand.number", new_line: "[stated] The Hull stand is number 14." });
  check("the file on GitHub has all three changes", /number 31/.test(s.github.files.get("topics/check.md") ?? "") && /number 14/.test(s.github.files.get("topics/check.md") ?? ""), s.github.files.get("topics/check.md"));
  check("commits carry the signed-in user", s.github.commits.length > 0 && s.github.commits.every((c) => c.includes("Memory-User: person-1001")), s.github.commits);
  const back = await call("log_handback", { agent: "check", model: "none", task: "check", claims: ["it runs"], tests_run: [] });
  await call("log_outcome", { handback_id: back.id, kind: "accepted" });
  const facts = [{ text: "The Hull stand is number 16.", tag: "stated", key: "stand.number", path: "topics/check.md" }];
  const saved = await call("memory_save_session", { summary: "Stand numbers", facts });
  check("a saved session closes the old line and adds the new one", /number 16/.test(s.github.files.get("topics/check.md") ?? ""), s.github.files.get("topics/check.md"));
  const beforeSave = s.github.commits.length;
  await call("memory_save_session", { summary: "Stand numbers", facts });
  check("the same save again writes nothing", s.github.commits.length === beforeSave, s.github.commits.slice(beforeSave));
  await call("memory_undo", { save_id: saved.save_id });
  check("an undo takes it out again", !/number 16/.test(s.github.files.get("topics/check.md") ?? ""), s.github.files.get("topics/check.md"));
  await call("memory_delete", { path: "topics/check.md", version: version("topics/check.md") });
  const run = ((await call("run_start", { title: "Check run" })).run as { id: string }).id;
  await call("run_update", { id: run, event: { kind: "progress", text: "half way" } });
  await call("run_finish", { id: run, status: "done", result: "ok" });
  await call("run_list", {});
  await call("memory_save_document", { title: "Check doc", description: "A made-up document", source_url: "urn:check:1", source_type: "other", text: "One line about the Ghent fair.\n".repeat(50) });
  await call("memory_read_document", { slug: "check-doc" });
  await call("memory_delete_document", { slug: "check-doc", version: version("docs/check-doc/index.md") });
  const bytes = randomBytes(3_000_000);
  const up = await call("memory_request_upload", { filename: "check.pdf", mime_type: "application/pdf", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  const path = new URL(String(up.upload_url)).pathname;
  const put = (body: Uint8Array): Promise<Response> => s.fetch(path, { method: "PUT", headers: { "Content-Type": "application/pdf" }, body: body as BodyInit });
  const wrong = await put(randomBytes(bytes.length));
  check("an upload with other bytes is refused", wrong.status === 422, wrong.status);
  const good = await put(bytes);
  check("the upload is stored", good.status === 201, await good.text());
  // Refused before the body is read, which wrangler dev's own proxy sometimes turns into a 500: then ask again.
  let again = await put(bytes);
  for (let i = 0; i < 3 && again.status === 500; i++) again = await put(bytes);
  check("the upload URL works once", again.status === 409, again.status);
  await call("memory_complete_upload", { upload_id: up.upload_id, description: "A made-up file" });
  const got = await call("memory_get_file", { slug: "check" });
  const down = await s.fetch(new URL(String(got.download_url)).pathname);
  check("the download returns the same bytes", Buffer.from(await down.arrayBuffer()).equals(bytes) && down.headers.get("content-disposition")?.startsWith("attachment") === true, down.status);
  await call("memory_clean_up_files", {});
  await call("memory_delete_file", { slug: "check", version: version("files/check.md") });
  return { reads, used };
}

/** What the cron trigger does, through wrangler dev's own address for it. */
async function cron(s: Server): Promise<{ status: number; reads: number; commits: string[]; ms: number }> {
  const [reads, commits, from] = [s.github.snapshots, s.github.commits.length, performance.now()];
  const res = await s.fetch("/cdn-cgi/handler/scheduled?cron=17+3+*+*+*");
  await res.text();
  return { status: res.status, reads: s.github.snapshots - reads, commits: s.github.commits.slice(commits), ms: Math.round(performance.now() - from) };
}

const names = async (s: Server, token: string): Promise<string[]> => ((await s.rpc(token, "tools/list")).tools as { name: string }[]).map((t) => t.name).sort();
const hello = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "check", version: "1" } };

async function plain(object: "off" | "missing"): Promise<{ edges: Record<string, unknown>; reads: Record<string, string> }> {
  const s = await start(object === "off" ? "Object bound but switched off" : "No object: everything in the Worker", object);
  try {
    const token = await s.signIn(1001);
    const refused = await edges(s, token);
    const offered = await names(s, token);
    same("offers every tool but memory_brief", offered, TOOLS.map((t) => t.name).filter((n) => n !== "memory_brief").sort());
    const everything = JSON.stringify([await s.rpc(token, "initialize", hello), await s.rpc(token, "tools/list"), await s.rpc(token, "prompts/list"), await s.rpc(token, "prompts/get", { name: "session-brief", arguments: {} })]);
    check("nothing it says mentions memory_brief", !everything.includes("memory_brief"));
    const { reads } = await everyTool(s, token);
    const night = await cron(s);
    check("the nightly tidy is skipped, and reads nothing", night.status === 200 && night.reads === 0 && night.commits.length === 0, night);
    if (object === "off") check("nothing reached the object", (await s.object("boot")).requests === 0);
    return { edges: refused, reads };
  } finally {
    await s.stop();
  }
}

/** The object ends while a write has reached GitHub and its answer has not. Every kind of client must be told, and soon. */
async function endsMidCall(s: Server, token: string): Promise<void> {
  const append = (name: string): { name: string; arguments: Record<string, unknown> } => ({ name: "memory_append", arguments: { path: `topics/stand-${name.toLowerCase()}.md`, lines: [`[stated] The ${name} stand is blue.`], description: "Made up" } });
  const KILL_MS = 1000;
  s.github.holdWrites = 6000;
  /** What `ask` gave, how long after the object's end, and how many commits it made. */
  const during = async <T>(ask: () => Promise<T>): Promise<{ got: T; after: number; commits: number }> => {
    const before = s.github.commits.length;
    const pending = ask();
    await new Promise((r) => setTimeout(r, KILL_MS));
    const killed = performance.now();
    await s.object("abort");
    const got = await pending;
    return { got, after: Math.round(performance.now() - killed), commits: s.github.commits.length - before };
  };
  const read = (r: Response): Promise<{ status: number; type: string; body: string }> => r.text().then((body) => ({ status: r.status, type: r.headers.get("content-type") ?? "", body }), (e: unknown) => ({ status: r.status, type: "", body: `broken: ${String(e)}` }));
  const message = "The memory server could not finish this request. Try again in a few seconds; check first whether a write went through.";
  const error = (id: unknown): unknown => ({ jsonrpc: "2.0", id, error: { code: -32603, message } });
  const events = (body: string): unknown[] => body.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as unknown);

  const old = await during(() => s.post(token, { jsonrpc: "2.0", id: "call-1", method: "tools/call", params: append("Bergen") }).then(read));
  check(`object ends mid-call, 2025 client: an error with its id (${old.after} ms later)`, old.got.status === 200 && JSON.stringify(events(old.got.body)) === JSON.stringify([error("call-1")]) && old.after < 3000 && old.commits === 1, old);

  const batch = await during(() => s.post(token, [{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: append("Lund") }], { "MCP-Protocol-Version": "2025-03-26" }).then(read));
  const answers = events(batch.got.body) as { id: unknown; result?: unknown; error?: unknown }[];
  check(`object ends mid-call, two requests in one: the finished one keeps its answer (${batch.after} ms later)`, answers.length === 2 && answers.some((m) => m.id === 1 && m.result !== undefined) && answers.some((m) => m.id === 2 && m.error !== undefined) && batch.after < 3000, batch);

  const meta = { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "check", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } };
  const now = await during(() => s.post(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { ...append("Turku"), ...meta } }, { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "memory_append" }).then(read));
  check(`object ends mid-call, 2026 client: 503 that says so (${now.after} ms later)`, now.got.status === 503 && now.got.body.includes(message) && now.after < 3000 && now.commits === 1, now);

  for (const [label, mode] of [["2025", "legacy"], ["2026-07-28", { pin: "2026-07-28" }]] as const) {
    const client = new Client({ name: "check", version: "1" }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${s.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const r = await during(() => client.callTool(append(`Oulu${label}`)).then((x) => JSON.stringify(x), (e: unknown) => `rejected: ${String(e)}`));
    check(`object ends mid-call, official client speaking ${label}: the call fails with the reason (${r.after} ms later)`, r.got.startsWith("rejected") && r.got.includes(message) && r.after < 3000 && r.commits === 1, r);
    await client.close();
  }
  s.github.holdWrites = 0;
}

async function withObject(without: { edges: Record<string, unknown>; reads: Record<string, string> }): Promise<void> {
  const s = await start("With the memory object", "on");
  try {
    const [a, b] = [await s.signIn(1001), await s.signIn(1002)];
    const refused = await edges(s, a);
    for (const [name, answer] of Object.entries(without.edges)) same(`same answer: ${name}`, refused[name], answer);
    const { reads, used } = await everyTool(s, a);
    for (const [name, text] of Object.entries(without.reads)) check(`same text: ${name}`, reads[name] === text);
    same("offers every tool", await names(s, a), TOOLS.map((t) => t.name).sort());
    check("tells agents to call memory_brief first", String((await s.rpc(a, "initialize", hello)).instructions).startsWith("Call memory_brief first"));

    await s.object("abort");
    const t0 = performance.now();
    const cold = await s.tool(a, "memory_brief", { task: "prepare the investor update", also: ["budget and launch date"] });
    const t1 = performance.now();
    const warm = await s.tool(a, "memory_brief", { task: "plan the Leeds photo shoot" });
    used.add("memory_brief");
    check(`memory_brief (${Math.round(t1 - t0)} ms after a restart, ${Math.round(performance.now() - t1)} ms the next, wall time)`, cold.ok && warm.ok && cold.text.includes("preferences.md"), cold.text);
    same("every tool was called", [...used].sort(), TOOLS.map((t) => t.name).sort());

    const mine = ((await s.tool(a, "run_start", { title: "Run of 1001" })).data.run as { id: string }).id;
    const theirs = ((await s.tool(b, "run_start", { title: "Run of 1002" }, { "X-Commonplace-Caller": FORGED })).data.run as { id: string }).id;
    const titles = async (token: string, headers: Record<string, string> = {}): Promise<string> => (await s.tool(token, "run_list", {}, headers)).text;
    check("run_list shows each user their own runs", /Run of 1001/.test(await titles(a)) && !/Run of 1002/.test(await titles(a)) && !/Run of 1001/.test(await titles(b)));
    check("a forged caller header changes nothing", !/Run of 1002/.test(await titles(a, { "X-Commonplace-Caller": FORGED })));
    const api = async (token: string, id: string): Promise<number> => (await s.fetch(`/api/runs/${id}`, { headers: { Authorization: `Bearer ${token}`, "X-Commonplace-Caller": FORGED } })).status;
    same("/api/runs/:id answers only the owner", [await api(a, mine), await api(b, mine), await api(a, theirs), await api(b, theirs)], [200, 404, 404, 200]);

    const before = s.github.commits.length;
    const mixed = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const who = i % 2 ? b : a;
        const id = i % 2 ? 1002 : 1001;
        const kind = i % 5;
        if (kind === 0) return (await s.tool(who, "memory_brief", { task: `prepare meeting ${i} in Hull` })).ok;
        if (kind === 1) return (await s.tool(who, "memory_search", { query: "supplier contract" })).ok;
        if (kind === 2) return (await s.tool(who, "memory_append", { path: `topics/parallel-${i}.md`, lines: [`[stated] Written by ${id} in call ${i}.`], description: "Parallel" })).ok;
        if (kind === 3) return (await s.tool(who, "run_start", { title: `Parallel ${i} of ${id}` })).ok;
        const text = await titles(who);
        return text.includes(`Run of ${id}`) && !text.includes(`of ${id === 1001 ? 1002 : 1001}`);
      }),
    );
    check("20 calls at once, two users, all answered and kept apart", mixed.every(Boolean), mixed);
    const written = s.github.commits.slice(before);
    check("each parallel write has its own user on the commit", written.length === 4 && written.every((c) => new RegExp(`parallel-(\\d+)`).test(c) && c.includes(`Memory-User: person-${Number(/parallel-(\d+)/.exec(c)?.[1]) % 2 ? 1002 : 1001}`)), written);

    const at = s.github.snapshots;
    for (const token of [a, b, a, b]) await s.tool(token, "memory_search", { query: "newsletter" });
    check("chats share one snapshot of the memory", s.github.snapshots - at <= 1, s.github.snapshots - at);

    const night = await cron(s);
    check(`the nightly tidy runs in the object, as one commit (${night.ms} ms, wall time)`, night.status === 200 && night.reads > 0 && night.commits.length === 1 && night.commits[0]?.includes("nightly-tidy") === true, night);

    const stop = new AbortController();
    const gone = s.post(a, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_brief", arguments: { task: "a task nobody waits for" } } }, {}, stop.signal).catch(() => "aborted");
    setTimeout(() => stop.abort(), 15);
    await gone;
    check("a caller that hangs up harms nobody", (await s.tool(b, "memory_search", { query: "pillow" })).ok);

    const modern = await s.post(a, { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "check", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }, { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover" });
    check("a 2026-07-28 client is answered", modern.status === 200 && (await modern.text()).includes("Call memory_brief first"), modern.status);
    const listen = { jsonrpc: "2.0", id: 1, method: "subscriptions/listen", params: { notifications: { toolsListChanged: true }, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "check", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } };
    const count = async (): Promise<number> => (await s.object("boot")).requests ?? 0;
    const n = await count();
    const hush = new AbortController();
    const open = await s.post(a, listen, { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "subscriptions/listen" }, hush.signal);
    check("a subscription is held by the Worker, not the object", open.status === 200 && (await count()) === n, [open.status, await count(), n]);
    const unnamed = await s.post(a, listen, { "MCP-Protocol-Version": "2026-07-28" });
    check("a subscription without its header is refused, so it cannot reach the object and stay", unnamed.status === 400, unnamed.status);

    const first = await s.object("boot");
    await new Promise((r) => setTimeout(r, 25_000));
    const second = await s.object("boot");
    check("the object leaves memory when idle, also with a subscription open", first.started !== second.started, [first, second]);
    hush.abort();
    check("and answers after it", (await s.tool(a, "memory_brief", { task: "plan the week" })).ok);

    await endsMidCall(s, a);
    check("and the next call works", (await s.tool(b, "memory_search", { query: "duvet" })).ok);
  } finally {
    await s.stop();
  }
}

const without = await plain("missing");
await plain("off");
await withObject(without);
process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
process.exitCode = failed > 0 ? 1 : 0;
