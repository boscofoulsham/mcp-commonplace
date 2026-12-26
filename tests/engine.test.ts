// The memory object (src/worker/engine.ts) and the Worker's side of it: who it believes, what reaches it, and that the
// Worker does the work itself without it. The object runs in Node here; scripts/engine-check runs it in workerd.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ToolContext } from "../src/core/types.ts";

const RESOURCE = "https://memory.snoozly.example/mcp";
const ORIGIN = new URL(RESOURCE).origin;
const calls: ToolContext[] = [];

vi.mock("../src/core/tools.ts", () => {
  const tool = (name: string, description: string) => ({
    name,
    title: name,
    description,
    inputSchema: z.object({ wait: z.number().optional() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    handler: async (ctx: ToolContext, input: { wait?: number }) => {
      calls.push(ctx);
      await new Promise((r) => setTimeout(r, input.wait ?? 0));
      return { text: `${ctx.actor.user}/${ctx.actor.client}/${ctx.actor.userId}` };
    },
  });
  return { TOOLS: [tool("memory_brief", "The brief."), tool("probe", "First. Call memory_brief first; then this. Last.")] };
});
vi.mock("../src/store/github.ts", () => ({ GitHubStore: class {} }));
const runsAsked: unknown[] = [];
vi.mock("../src/store/runs-d1.ts", () => ({
  D1RunStore: class {
    async list(owner: number) {
      runsAsked.push(owner);
      return [{ id: `run-of-${owner}` }];
    }
  },
}));

const { apiHandler, default: worker } = await import("../src/worker/index.ts");
const { MemoryEngine } = await import("../src/worker/engine.ts");
const { CALLER_HEADER } = await import("../src/worker/engine-client.ts");

const SETTINGS = {
  MCP_RESOURCE: RESOURCE,
  ALLOWED_GITHUB_IDS: "1001,1002",
  MEMORY_REPO: "alex-example/memory",
  GITHUB_CLIENT_ID: "Iv1.synthetic",
  GITHUB_CLIENT_SECRET: "synthetic-client-secret",
  MEMORY_GITHUB_TOKEN: "github_pat_synthetic_storage_token_0001",
  DASHBOARD_ORIGINS: "https://dash.snoozly.example",
};

/** An environment with the object bound; `seen` holds what reached it. */
function withEngine(over: Record<string, unknown> = {}) {
  const seen: Request[] = [];
  const env = { ...SETTINGS, RUNS_DB: {}, ...over } as unknown as Env;
  const object = new MemoryEngine({ waitUntil() {} } as unknown as DurableObjectState, env);
  const ns = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: (r: Request) => {
        seen.push(r.clone());
        return object.fetch(r);
      },
    }),
  };
  if (!("MEMORY_ENGINE" in over)) Object.assign(env, { MEMORY_ENGINE: ns });
  return { env, seen };
}

const ctxFor = (githubId: string, login: string, scope = ["memory"]): ExecutionContext =>
  ({
    props: { githubId, login, client: `client-of-${login}` },
    auth: { token: "opaque", audience: RESOURCE, scope, clientId: "c" },
    waitUntil() {},
    passThroughOnException() {},
  }) as unknown as ExecutionContext;

const rpc = (method: string, params: unknown = {}, headers: Record<string, string> = {}): Request =>
  new Request(RESOURCE, {
    method: "POST",
    headers: { host: new URL(RESOURCE).host, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", Authorization: "Bearer opaque", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

async function resultOf(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  return (JSON.parse(line ? line.slice(6) : text) as { result: Record<string, unknown> }).result;
}
const probe = (wait = 0) => ({ name: "probe", arguments: { wait } });
const said = async (res: Response) => ((await resultOf(res)).content as { text: string }[])[0]?.text;

beforeEach(() => {
  calls.length = 0;
  runsAsked.length = 0;
});

describe("who the object believes", () => {
  it("gets the verified caller, whatever the client puts in the same header", async () => {
    const { env, seen } = withEngine();
    const forged = encodeURIComponent(JSON.stringify({ kind: "mcp", props: { githubId: "1002", login: "mallory", client: "x" } }));
    const res = await apiHandler.fetch(rpc("tools/call", probe(), { [CALLER_HEADER]: forged, Cookie: "a=b" }), env, ctxFor("1001", "alex"));
    expect(await said(res)).toBe("alex/client-of-alex/1001");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers.get(CALLER_HEADER)).not.toContain("mallory");
    expect(seen[0]?.headers.has("Authorization")).toBe(false);
    expect(seen[0]?.headers.has("Cookie")).toBe(false);
  });

  it("keeps callers apart when their requests overlap", async () => {
    const { env } = withEngine();
    const people = Array.from({ length: 20 }, (_, i) => (i % 2 ? (["1001", "alex"] as const) : (["1002", "sam"] as const)));
    const answers = await Promise.all(people.map(([id, login], i) => apiHandler.fetch(rpc("tools/call", probe(20 - i)), env, ctxFor(id, login)).then(said)));
    expect(answers).toEqual(people.map(([id, login]) => `${login}/client-of-${login}/${id}`));
  });

  it("is not asked for an account or scope the Worker refuses", async () => {
    const { env, seen } = withEngine();
    expect((await apiHandler.fetch(rpc("tools/list"), env, ctxFor("9", "eve"))).status).toBe(403);
    expect((await apiHandler.fetch(rpc("tools/list"), env, ctxFor("1001", "alex", []))).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it("refuses a request without a job, and one for an account that is not allowed", async () => {
    const { env } = withEngine();
    const object = new MemoryEngine({} as DurableObjectState, env);
    expect((await object.fetch(rpc("tools/list"))).status).toBe(403);
    const job = encodeURIComponent(JSON.stringify({ kind: "mcp", props: { githubId: "9", login: "eve", client: "x" } }));
    expect((await object.fetch(rpc("tools/list", {}, { [CALLER_HEADER]: job }))).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("reads runs for the token's owner only, and the Worker adds the CORS headers", async () => {
    const { env, seen } = withEngine();
    Object.assign(env, { OAUTH_PROVIDER: { unwrapToken: async () => ({ audience: RESOURCE, scope: ["memory"], grant: { props: { githubId: "1002", login: "sam", client: "c" } } }) } });
    const { runsApi } = await import("../src/worker/runs-api.ts");
    const { loadConfig } = await import("../src/worker/config.ts");
    const cfg = loadConfig(env);
    if (!cfg.ok) throw new Error("bad test settings");
    const ask = (headers: Record<string, string>) => runsApi(new Request(`${ORIGIN}/api/runs`, { headers: { Origin: "https://dash.snoozly.example", ...headers } }), env, cfg.config);
    const res = await ask({ Authorization: "Bearer t", [CALLER_HEADER]: encodeURIComponent('{"kind":"runs","props":{"githubId":"1001","login":"alex","client":"c"}}') });
    expect(await res.json()).toEqual({ runs: [{ id: "run-of-1002" }] });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://dash.snoozly.example");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(runsAsked).toEqual([1002]);
    expect(seen).toHaveLength(1);
    expect((await ask({})).status).toBe(401);
    expect(seen).toHaveLength(1);
  });

  it("is not reached by a file URL that is not signed", async () => {
    const { env, seen } = withEngine({ FILES: {}, FILE_URL_SECRET: "not-a-secret-just-some-test-words-in-a-row" });
    const res = await worker.fetch(new Request(`${ORIGIN}/files/upload/abc.def`, { method: "PUT", body: "x" }), env, ctxFor("1001", "alex"));
    expect(res.status).toBeGreaterThanOrEqual(403);
    expect(seen).toEqual([]);
  });
});

describe("where the work runs", () => {
  const listed = async (env: Env) => (await resultOf(await apiHandler.fetch(rpc("tools/list"), env, ctxFor("1001", "alex")))).tools as { name: string; description: string }[];
  const started = async (env: Env) =>
    (await resultOf(await apiHandler.fetch(rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } }), env, ctxFor("1001", "alex")))).instructions as string;

  it("offers memory_brief through the object", async () => {
    const { env } = withEngine();
    expect((await listed(env)).map((t) => t.name)).toEqual(["memory_brief", "probe"]);
    expect(await started(env)).toContain("Call memory_brief first");
  });

  it.each([
    ["no binding", { MEMORY_ENGINE: undefined }],
    ["the switch off", { USE_MEMORY_ENGINE: "off" }],
  ])("does everything in the Worker with %s, and neither offers nor mentions memory_brief", async (_name, over) => {
    const { env, seen } = withEngine(over);
    expect(await said(await apiHandler.fetch(rpc("tools/call", probe()), env, ctxFor("1001", "alex")))).toBe("alex/client-of-alex/1001");
    const tools = await listed(env);
    expect(tools.map((t) => t.name)).toEqual(["probe"]);
    expect(tools[0]?.description).toMatch(/^First\. Use it at the start of every task[^.]*\. Last\.$/);
    expect(await started(env)).not.toContain("memory_brief");
    expect(seen).toEqual([]);
  });

  it("still offers memory_brief from a Worker on localhost", async () => {
    const { env } = withEngine({ MEMORY_ENGINE: undefined, MCP_RESOURCE: "http://localhost:8787/mcp" });
    const req = new Request("http://localhost:8787/mcp", rpc("tools/list"));
    req.headers.set("host", "localhost:8787");
    const tools = (await resultOf(await apiHandler.fetch(req, env, ctxFor("1001", "alex")))).tools as { name: string }[];
    expect(tools.map((t) => t.name)).toContain("memory_brief");
  });

  it("answers 503 when the object fails, and does not repeat the work", async () => {
    const { env } = withEngine({ MEMORY_ENGINE: { idFromName: () => "x", get: () => ({ fetch: async () => { throw new Error("private detail"); } }) } });
    const res = await apiHandler.fetch(rpc("tools/call", probe()), env, ctxFor("1001", "alex"));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("5");
    expect(await res.text()).not.toContain("private detail");
    expect(calls).toEqual([]);
  });

  describe("when the object ends in the middle of an answer", () => {
    /** The real object behind a stub that passes `bytes` of the answer's body on, then breaks or closes it. */
    const breaking = (bytes: number, how: "error" | "close" = "error") => {
      const { env } = withEngine();
      const object = new MemoryEngine({ waitUntil() {} } as unknown as DurableObjectState, env);
      const fetch = async (r: Request): Promise<Response> => {
        const res = await object.fetch(r);
        const whole = new Uint8Array(await res.clone().arrayBuffer());
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(c) {
            if (!sent && bytes > 0) c.enqueue(whole.slice(0, bytes));
            else if (how === "error") c.error(new Error("private detail"));
            else c.close();
            sent = true;
          },
        });
        return new Response(body, res);
      };
      return Object.assign(env, { MEMORY_ENGINE: { idFromName: () => "x", get: () => ({ fetch }) } });
    };
    const ask = async (env: Env, body: unknown): Promise<Response> => apiHandler.fetch(new Request(rpc("tools/list"), { body: JSON.stringify(body) }), env, ctxFor("1001", "alex"));
    const messages = (text: string) => text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as { id: unknown; result?: unknown; error?: { message: string } });
    const call = (id: unknown) => ({ jsonrpc: "2.0", id, method: "tools/call", params: probe() });

    it.each([
      ["before anything was sent", 0, "error"],
      ["inside the result", 40, "error"],
      ["by closing before anything was sent", 0, "close"],
      ["by closing inside the result", 40, "close"],
    ] as const)("sends an error with the request's id, %s", async (_name, bytes, how) => {
      for (const id of [7, "seven\u00e9"]) {
        const res = await ask(breaking(bytes, how), call(id));
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/event-stream");
        expect([...res.headers.keys()].filter((k) => k.startsWith("x-commonplace"))).toEqual([]);
        const text = await res.text();
        expect(messages(text)).toEqual([{ jsonrpc: "2.0", id, error: { code: -32603, message: expect.stringContaining("check first whether a write went through") } }]);
        expect(text).not.toContain("private detail");
      }
    });

    it("adds nothing to an answer that was already complete", async () => {
      const text = await (await ask(breaking(1e6), call(7))).text();
      expect(messages(text)).toEqual([{ jsonrpc: "2.0", id: 7, result: expect.anything() }]);
    });

    it("answers what is still open of several requests sent together", async () => {
      const batch = [call(1), { jsonrpc: "2.0", method: "notifications/initialized" }, call("b"), call(3)];
      const all = await (await ask(withEngine().env, batch)).text();
      const first = all.indexOf("\n\n") + 2;
      const got = messages(await (await ask(breaking(new TextEncoder().encode(all.slice(0, first)).length + 5), batch)).text());
      expect(got.map((m) => m.id).sort()).toEqual([1, 3, "b"]);
      expect(got.filter((m) => m.error)).toHaveLength(2);
    });

    it("passes a whole answer through unchanged, and a hang-up on to the object", async () => {
      const { env } = withEngine();
      const viaObject = await ask(env, call(7));
      expect([...viaObject.headers.keys()].filter((k) => k.startsWith("x-commonplace"))).toEqual([]);
      expect(await viaObject.text()).toBe(await (await ask(withEngine({ USE_MEMORY_ENGINE: "off" }).env, call(7))).text());
      let hungUp = false;
      const open = new Response(new ReadableStream({ cancel: () => void (hungUp = true) }), { headers: { "content-type": "text/event-stream" } });
      Object.assign(env, { MEMORY_ENGINE: { idFromName: () => "x", get: () => ({ fetch: async () => open }) } });
      await (await ask(env, call(7))).body?.cancel();
      expect(hungUp).toBe(true);
    });

    /** An answer to request 7 whose stream is `body`. */
    const streaming = (body: ReadableStream<Uint8Array>) =>
      Object.assign(withEngine().env, {
        MEMORY_ENGINE: { idFromName: () => "x", get: () => ({ fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream", "x-commonplace-ids": encodeURIComponent("[7]") } }) }) },
      });

    it("does not report a client that hangs up as a failure", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const reader = (await ask(streaming(new ReadableStream()), call(7))).body!.getReader();
        const waiting = reader.read();
        await reader.cancel();
        await waiting;
        await new Promise((r) => setTimeout(r, 5));
        expect(logged).not.toHaveBeenCalled();
      } finally {
        logged.mockRestore();
      }
    });

    it("keeps an answer whose last two newlines have an empty chunk between them", async () => {
      const parts = ['event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{}}\n', "", "\n"].map((t) => new TextEncoder().encode(t));
      const env = streaming(new ReadableStream({ pull: (c) => (parts.length > 0 ? c.enqueue(parts.shift()!) : c.close()) }));
      expect(messages(await (await ask(env, call(7))).text())).toEqual([{ jsonrpc: "2.0", id: 7, result: {} }]);
    });
  });

  it("runs scheduled work in the object when it is on, and without it only on localhost", async () => {
    const { SCHEDULED_JOBS } = await import("../src/worker/serve.ts");
    const ran: string[] = [];
    const jobs = SCHEDULED_JOBS.splice(0, Infinity, async (_env, cfg, at) => ran.push(`${cfg.memoryRepo.repo} ${at.toISOString()}`));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(jobs).toHaveLength(2); // the tidy, then the index
      const time = Date.parse("2026-12-26T03:17:00Z");
      const { env } = withEngine();
      const object = new MemoryEngine({} as DurableObjectState, env);
      const asked: number[] = [];
      Object.assign(env, { MEMORY_ENGINE: { idFromName: () => "x", get: () => ({ runScheduled: async (t: number) => { asked.push(t); await object.runScheduled(t); } }) } });
      await worker.scheduled({ scheduledTime: time } as ScheduledController, env);
      expect(asked).toEqual([time]);
      const plain = { USE_MEMORY_ENGINE: "off" };
      await worker.scheduled({ scheduledTime: time } as ScheduledController, withEngine(plain).env);
      expect(ran).toHaveLength(1);
      expect(log).toHaveBeenCalledTimes(1);
      await worker.scheduled({ scheduledTime: time } as ScheduledController, withEngine({ ...plain, MCP_RESOURCE: "http://localhost:8787/mcp" }).env);
      expect(ran).toEqual(Array(2).fill("memory 2026-12-26T03:17:00.000Z"));
    } finally {
      log.mockRestore();
      SCHEDULED_JOBS.splice(0, Infinity, ...jobs);
    }
  });

  it("keeps a subscription, which stays open, out of the object", async () => {
    const { env, seen } = withEngine();
    await (await apiHandler.fetch(rpc("subscriptions/listen", {}, { "Mcp-Method": "subscriptions/listen" }), env, ctxFor("1001", "alex"))).body?.cancel();
    expect(seen).toEqual([]);
  });
});
