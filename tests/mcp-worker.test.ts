// Worker wiring for v2 (src/worker/index.ts): retrieval dependencies per request, built only after
// the allowlist and scope checks, and the 3.0.0 server version. Synthetic values only.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { RetrievalDeps, ToolContext } from "../src/core/types.ts";

const RESOURCE = "https://mcp-commonplace.example.workers.dev/mcp";
const toolCalls: ToolContext[] = [];
const depsCalls: unknown[][] = [];
let depsResult: RetrievalDeps | undefined;

vi.mock("../src/core/tools.ts", () => ({
  TOOLS: [
    {
      name: "probe",
      title: "Probe",
      description: "Records the tool context.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      handler: async (ctx: ToolContext) => {
        toolCalls.push(ctx);
        return { text: "ok", data: { ok: true } };
      },
    },
  ],
}));

vi.mock("../src/store/github.ts", () => ({ GitHubStore: class {} }));

vi.mock("../src/worker/retrieval.ts", () => ({
  retrievalDepsFromEnv: (...args: unknown[]) => {
    depsCalls.push(args);
    return depsResult;
  },
  nightlyIndex: async () => undefined,
}));

const entry = await import("../src/worker/index.ts");
const { apiHandler, default: worker } = entry;
const { VERSION } = await import("../src/worker/version.ts");

function env(overrides: Record<string, string> = {}): Env {
  return {
    MCP_RESOURCE: RESOURCE,
    ALLOWED_GITHUB_IDS: "1001",
    MEMORY_REPO: "alex-example/memory",
    GITHUB_CLIENT_ID: "Iv1.synthetic",
    GITHUB_CLIENT_SECRET: "synthetic-client-secret",
    MEMORY_GITHUB_TOKEN: "github_pat_synthetic_storage_token_0001",
    ...overrides,
  } as unknown as Env;
}

function execCtx(githubId = "1001", scope = ["memory"]): ExecutionContext {
  return {
    props: { githubId, login: "alex", client: "claude-work" },
    auth: { token: "opaque-access-token", audience: RESOURCE, scope, clientId: "dcr-client-1" },
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
}

function call(method = "tools/call", params: Record<string, unknown> = { name: "probe", arguments: {} }): Request {
  return new Request(RESOURCE, {
    method: "POST",
    headers: {
      host: "mcp-commonplace.example.workers.dev",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

beforeEach(() => {
  toolCalls.length = 0;
  depsCalls.length = 0;
  depsResult = undefined;
});

describe("retrieval wiring", () => {
  it("puts the request's retrieval dependencies on the tool context", async () => {
    depsResult = { onWrite: async () => {} };
    const e = env();
    const c = execCtx();
    const res = await apiHandler.fetch(call(), e, c);
    expect(res.status).toBe(200);
    expect(depsCalls).toHaveLength(1);
    expect(depsCalls[0]![3]).toEqual({ reconcile: true });
    const [envArg, storeArg, ctxArg] = depsCalls[0]!;
    expect(envArg).toBe(e);
    expect(ctxArg).toBe(c);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]!.retrieval).toBe(depsResult);
    expect(toolCalls[0]!.store).toBe(storeArg);
  });

  it("leaves retrieval off the context without the optional bindings (lexical search)", async () => {
    await apiHandler.fetch(call(), env(), execCtx());
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).not.toHaveProperty("retrieval");
  });

  it("never builds them for a request refused by the allowlist or the scope check", async () => {
    expect((await apiHandler.fetch(call(), env(), execCtx("2002"))).status).toBe(403);
    expect((await apiHandler.fetch(call(), env(), execCtx("1001", []))).status).toBe(403);
    expect(depsCalls).toHaveLength(0);
    expect(toolCalls).toHaveLength(0);
  });
});

describe("entry module", () => {
  it("exports only functions and handler objects, or the Workers runtime refuses to start it", () => {
    for (const value of Object.values(entry)) expect(["function", "object"]).toContain(typeof value);
  });
});

describe("server version", () => {
  it("reports 3.0.0 in serverInfo", async () => {
    expect(VERSION).toBe("3.0.0");
    const res = await apiHandler.fetch(
      call("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } }),
      env(),
      execCtx(),
    );
    const text = await res.text();
    const data = JSON.parse(text.split("\n").find((l) => l.startsWith("data: "))!.slice(6)) as { result: { serverInfo: unknown } };
    expect(data.result.serverInfo).toEqual({ name: "mcp-commonplace", version: "3.0.0" });
  });
});

describe("a JSON-RPC batch", () => {
  it.each(["[", " \n\t[", "\uFEFF["])("starts no index reconcile, and is still answered: %j", async (start) => {
    const one = { jsonrpc: "2.0", method: "tools/call", params: { name: "probe", arguments: {} } };
    const request = new Request(call(), { body: start + JSON.stringify([{ ...one, id: 1 }, { ...one, id: 2 }]).slice(1) });
    await (await apiHandler.fetch(request, env(), execCtx())).text();
    expect(depsCalls.map((c) => c[3])).toEqual([{ reconcile: false }]);
    if (start === "[") expect(toolCalls).toHaveLength(2);
  });
});

describe("the nightly trigger", () => {
  const controller = { scheduledTime: Date.parse("2026-12-10T03:17:00Z"), cron: "17 3 * * *", noRetry() {} } as unknown as ScheduledController;

  const local = { MCP_RESOURCE: "http://localhost:8787/mcp" };

  it('does nothing with TIDY = "off", and never throws', async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await worker.scheduled(controller, env({ ...local, TIDY: "off" }));
    expect(error).not.toHaveBeenCalled();
    // The store in this file has no methods, so the tidy fails; a missing setting stops it before that.
    await worker.scheduled(controller, env(local));
    await worker.scheduled(controller, env({ ...local, MEMORY_REPO: "" }));
    expect(error.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringContaining("nightly tidy failed"), expect.stringContaining("not configured")]);
    error.mockRestore();
  });

  it("is skipped with one log line on a deployed Worker without the memory object", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await worker.scheduled(controller, env());
    expect(error).not.toHaveBeenCalled();
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/scheduled work skipped.*USE_MEMORY_ENGINE/)]);
    vi.restoreAllMocks();
  });
});
