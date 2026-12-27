import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MemoryError, type ToolContext, type ToolDef } from "../src/core/types.ts";

const SECRET = "ghp_SyntheticSecretValue0123456789";

const seen: ToolContext[] = [];

vi.mock("../src/core/tools.ts", () => {
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
  const TOOLS: ToolDef[] = [
    {
      name: "fake_ok",
      title: "Fake OK",
      description: "Returns text and data.",
      inputSchema: z.object({ q: z.string().optional() }),
      annotations,
      handler: async (ctx, input) => {
        seen.push(ctx);
        return { text: `hello ${ctx.actor.client} ${String(input.q ?? "")}`, data: { q: input.q ?? null } };
      },
    },
    {
      name: "fake_memory_error",
      title: "Fake MemoryError",
      description: "Throws a MemoryError.",
      inputSchema: z.object({}),
      annotations,
      handler: async () => {
        throw new MemoryError("VERSION_CONFLICT", "profile.md changed since you read it.", {
          hint: "Read the file again and retry.",
          details: { current: "abc123" },
        });
      },
    },
    {
      name: "fake_crash",
      title: "Fake crash",
      description: "Throws an unexpected error holding a secret.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      handler: async () => {
        throw new Error(`fetch failed with Authorization: Bearer ${SECRET}`);
      },
    },
  ];
  return { TOOLS };
});

// Imported after vi.mock (hoisted) so register.ts sees the fake tool list.
const { buildServer, runTool, sanitiseClientInfo, SERVER_INSTRUCTIONS } = await import("../src/mcp/register.ts");
const { TOOLS } = await import("../src/core/tools.ts");

function context(client = "claude-work"): ToolContext {
  return { store: {} as ToolContext["store"], actor: { client, user: "alice" }, now: () => new Date("2026-12-05T00:00:00Z") };
}

/** Send one JSON-RPC request through the real stateless MCP handler. */
async function rpc(getContext: () => ToolContext, method: string, params: Record<string, unknown>, modern = false) {
  const handler = createMcpHandler(() => buildServer(getContext, { version: "0.0.0-test" }));
  const res = await handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": modern ? "2026-07-28" : "2025-06-18",
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    {},
    {} as ExecutionContext,
  );
  const text = await res.text();
  const json = text.startsWith("event:") ? text.split("\n").find((l) => l.startsWith("data: "))!.slice(6) : text;
  return JSON.parse(json) as { result?: Record<string, unknown>; error?: unknown };
}

describe("runTool", () => {
  const byName = (name: string) => TOOLS.find((t) => t.name === name)!;

  it("returns text content and structured data", async () => {
    const r = await runTool(byName("fake_ok"), context(), { q: "x" });
    expect(r.isError).toBeUndefined();
    expect(r.content).toEqual([{ type: "text", text: "hello claude-work x" }]);
    expect(r.structuredContent).toEqual({ q: "x" });
  });

  it("maps MemoryError to an isError result with code, message and hint", async () => {
    const r = await runTool(byName("fake_memory_error"), context(), {});
    expect(r.isError).toBe(true);
    const body = JSON.parse((r.content[0] as { text: string }).text);
    expect(body).toEqual({
      code: "VERSION_CONFLICT",
      message: "profile.md changed since you read it.",
      hint: "Read the file again and retry.",
      details: { current: "abc123" },
    });
  });

  it("hides unexpected error details, stacks and secrets", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runTool(byName("fake_crash"), context(), {});
    expect(r.isError).toBe(true);
    const text = (r.content[0] as { text: string }).text;
    expect(JSON.parse(text).code).toBe("UPSTREAM_ERROR");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("Bearer");
    expect(text).not.toMatch(/\bat .+:\d+/);
    // The log names the failure but not the message that held the secret.
    expect(spy.mock.calls.flat().join(" ")).not.toContain(SECRET);
    spy.mockRestore();
  });
});

describe("buildServer", () => {
  it("registers every tool with title, description, schema and annotations", async () => {
    const res = await rpc(() => context(), "tools/list", {});
    const tools = (res.result as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools.map((t) => t.name)).toEqual(["fake_ok", "fake_memory_error", "fake_crash"]);
    expect(tools[0]).toMatchObject({
      title: "Fake OK",
      description: "Returns text and data.",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    });
  });

  it("calls the handler with the context and maps errors over the wire", async () => {
    const ok = await rpc(() => context("grok"), "tools/call", { name: "fake_ok", arguments: { q: "hi" } });
    expect(ok.result).toMatchObject({ content: [{ type: "text", text: "hello grok hi" }], structuredContent: { q: "hi" } });

    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const crash = await rpc(() => context(), "tools/call", { name: "fake_crash", arguments: {} });
    spy.mockRestore();
    expect(crash.result?.isError).toBe(true);
    expect(JSON.stringify(crash)).not.toContain(SECRET);
  });

  it("records a sanitised clientInfo name from 2026-07-28 requests", async () => {
    seen.length = 0;
    await rpc(
      () => context(),
      "tools/call",
      {
        name: "fake_ok",
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "Claude\nMemory-Client: evil", version: "1.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
      true,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.actor.clientInfo).toBe("Claude Memory-Client evil");
    expect(seen[0]!.actor.client).toBe("claude-work");
  });

  it("says when to save one fact and when to save a session, so that no client needs a hook for it", () => {
    const line = (tool: string): string => SERVER_INSTRUCTIONS.split("\n").find((l) => l.includes(tool))!;
    expect(line("memory_append")).toMatch(/^- One durable fact now /);
    expect(line("memory_save_session")).toMatch(/^At the end of a session, or when asked to remember several things, call memory_save_session yourself/);
    expect(line("memory_save_session")).toContain("if both are true, do nothing");
  });

  it("sends instructions under 4,096 characters, in plain punctuation", () => {
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(4096);
    expect(SERVER_INSTRUCTIONS).not.toContain(String.fromCharCode(0x2014));
    for (const word of ["memory_brief", "memory_search", "profile.md", "preferences.md", "topics/agent-lessons.md", "memory_append", "log_handback", "[stated]"]) {
      expect(SERVER_INSTRUCTIONS).toContain(word);
    }
  });

  it("says when to report live runs, and that they may be off", () => {
    for (const word of ["run_start", "run_update", "run_finish", "NOT_CONFIGURED"]) expect(SERVER_INSTRUCTIONS).toContain(word);
  });

  it("puts memory_brief first, for clients that show only the start (v3)", () => {
    expect(SERVER_INSTRUCTIONS.slice(0, 60)).toContain("memory_brief first");
    // Said in tool and field names only, so it reads the same in every app.
    expect(SERVER_INSTRUCTIONS).not.toMatch(/\b(?:Claude|ChatGPT|Codex|Gemini|Grok|slash command|hook)\b/);
  });

  it("tells agents about memory_supersede for changed facts and as_of for past dates (v2)", () => {
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(4096);
    expect(SERVER_INSTRUCTIONS).toMatch(/fact has changed[^\n]*memory_supersede/);
    expect(SERVER_INSTRUCTIONS).toMatch(/what was true on[^\n]*as_of/);
    expect(SERVER_INSTRUCTIONS).toContain("include_history");
  });

  it("advertises an outputSchema for every tool, generic for tools without an explicit one (v2)", async () => {
    const res = await rpc(() => context(), "tools/list", {});
    const tools = (res.result as { tools: Array<{ outputSchema?: Record<string, unknown> }> }).tools;
    for (const tool of tools) expect(tool.outputSchema).toMatchObject({ type: "object" });
  });
});

describe("sanitiseClientInfo", () => {
  it("keeps one short line", () => {
    expect(sanitiseClientInfo("claude-ai")).toBe("claude-ai");
    expect(sanitiseClientInfo("a\r\nb")).toBe("a b");
    expect(sanitiseClientInfo("x".repeat(100))).toHaveLength(64);
    expect(sanitiseClientInfo("\n\n")).toBeUndefined();
    expect(sanitiseClientInfo(42)).toBeUndefined();
  });
});
