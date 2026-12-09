// Backward compatibility (DESIGN 7.1 rule 4, 7.9): the same server answers 2025-era clients
// (initialize handshake, stateless lane) and 2026-07-28 clients (no initialize, server/discover,
// per-request _meta envelope), through the real handler the Worker uses.
import { describe, expect, it } from "vitest";
import { TOOLS } from "../src/core/tools.ts";
import { CACHE_HINTS, SERVER_INSTRUCTIONS } from "../src/mcp/register.ts";
import { LEGACY, MODERN, resultOf, rpc, seededContext } from "./mcp-rpc.ts";

const { ctx } = await seededContext();
const getContext = () => ctx;
const TOOL_NAMES = TOOLS.map((t) => t.name);

type Tool = { name: string; outputSchema?: unknown };

async function toolNames(version: string): Promise<string[]> {
  return (resultOf(await rpc(getContext, "tools/list", {}, { version })).tools as Tool[]).map((t) => t.name);
}

describe("2025-11-25 clients", () => {
  it("initialize negotiates 2025-11-25 and returns identity, capabilities and instructions", async () => {
    const res = await rpc(getContext, "initialize", { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: "old-client", version: "1" } });
    expect(res.status).toBe(200);
    const result = resultOf(res);
    expect(result).toMatchObject({
      protocolVersion: LEGACY,
      serverInfo: { name: "mcp-commonplace", version: "2.0.0-test" },
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions: SERVER_INSTRUCTIONS,
    });
  });

  it("an initialize asking for 2026-07-28 without the envelope is answered on the newest 2025-era version", async () => {
    const result = resultOf(await rpc(getContext, "initialize", { protocolVersion: MODERN, capabilities: {}, clientInfo: { name: "x", version: "1" } }));
    expect(result.protocolVersion).toBe(LEGACY);
  });

  it("tools/list and tools/call memory_search work without a session", async () => {
    expect(await toolNames(LEGACY)).toEqual(TOOL_NAMES);
    const call = resultOf(await rpc(getContext, "tools/call", { name: "memory_search", arguments: { query: "Snoozly launch" } }));
    expect(call.isError).toBeUndefined();
    expect(call.structuredContent).toMatchObject({ query: "Snoozly launch", results: expect.arrayContaining([expect.objectContaining({ path: "areas/snoozly.md" })]) });
    // 2025-era results have no 2026 vocabulary.
    expect(call).not.toHaveProperty("resultType");
  });

  it("older 2025 versions (2025-06-18, 2025-03-26) still get the same tools", async () => {
    expect(await toolNames("2025-06-18")).toEqual(TOOL_NAMES);
    expect(await toolNames("2025-03-26")).toEqual(TOOL_NAMES);
  });

  it("list results carry no cache fields on the 2025 wire", async () => {
    const list = resultOf(await rpc(getContext, "tools/list", {}, { version: LEGACY }));
    expect(list).not.toHaveProperty("ttlMs");
    expect(list).not.toHaveProperty("cacheScope");
  });
});

describe("2026-07-28 clients", () => {
  it("server/discover advertises 2026-07-28, the capabilities and the instructions", async () => {
    const res = await rpc(getContext, "server/discover", {}, { version: MODERN });
    expect(res.status).toBe(200);
    expect(resultOf(res)).toMatchObject({
      supportedVersions: [MODERN],
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions: SERVER_INSTRUCTIONS,
      resultType: "complete",
      ...CACHE_HINTS["server/discover"],
    });
  });

  it("there is no initialize: a request with the envelope gets method-not-found", async () => {
    const res = await rpc(getContext, "initialize", { protocolVersion: MODERN, capabilities: {}, clientInfo: { name: "x", version: "1" } }, { version: MODERN });
    expect(res.body.error?.code).toBe(-32601);
  });

  it("tools/list carries the cache hint, and tools/call memory_search works with no handshake", async () => {
    const list = resultOf(await rpc(getContext, "tools/list", {}, { version: MODERN }));
    expect(list).toMatchObject({ ...CACHE_HINTS["tools/list"], resultType: "complete" });
    const call = resultOf(await rpc(getContext, "tools/call", { name: "memory_search", arguments: { query: "Snoozly launch" } }, { version: MODERN }));
    expect(call).toMatchObject({
      resultType: "complete",
      structuredContent: { query: "Snoozly launch", results: expect.arrayContaining([expect.objectContaining({ path: "areas/snoozly.md" })]) },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "mcp-commonplace", version: "2.0.0-test" } },
    });
  });

  it("refuses an unsupported protocol version with the supported list", async () => {
    const res = await rpc(getContext, "tools/list", {}, { version: "2099-01-01" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: -32022, data: { supported: [MODERN], requested: "2099-01-01" } });
  });

  it("enforces the standard Mcp-Method header (SDK validation, not ours)", async () => {
    const res = await rpc(getContext, "tools/list", {}, { version: MODERN, headers: { "mcp-method": undefined } });
    expect(res.status).toBe(400);
    expect(res.body.error?.code).toBe(-32020);
  });

  it("accepts a W3C traceparent in _meta and ignores it", async () => {
    const res = await rpc(
      getContext,
      "tools/call",
      { name: "memory_list", arguments: {} },
      { version: MODERN, meta: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" } },
    );
    expect(resultOf(res).isError).toBeUndefined();
  });
});

describe("both eras", () => {
  it("list the same tools, in TOOLS order, with the same definitions", async () => {
    const legacy = resultOf(await rpc(getContext, "tools/list", {}, { version: LEGACY })).tools as Tool[];
    const modern = resultOf(await rpc(getContext, "tools/list", {}, { version: MODERN })).tools as Tool[];
    expect(legacy.map((t) => t.name)).toEqual(TOOL_NAMES);
    expect(modern).toEqual(legacy);
  });

  it("list tools in the same order on every request (deterministic tools/list)", async () => {
    const runs = await Promise.all([1, 2, 3].map(() => toolNames(MODERN)));
    for (const names of runs) expect(names).toEqual(TOOL_NAMES);
  });

  it("return the same memory_search structuredContent", async () => {
    const args = { name: "memory_search", arguments: { query: "weekly sleep summary" } };
    const legacy = resultOf(await rpc(getContext, "tools/call", args, { version: LEGACY }));
    const modern = resultOf(await rpc(getContext, "tools/call", args, { version: MODERN }));
    expect(modern.structuredContent).toEqual(legacy.structuredContent);
    expect(modern.content).toEqual(legacy.content);
  });
});
