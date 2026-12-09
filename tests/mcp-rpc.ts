// Test helper for the tests/mcp-*.test.ts files: drives the real stateless handler (agents
// createMcpHandler + buildServer), exactly as the Worker does, with JSON-RPC over HTTP.
// Fictional data only (Snoozly Ltd, Alex Example).
import { createMcpHandler } from "agents/mcp/server";
import type { ToolContext } from "../src/core/types.ts";
import { buildServer } from "../src/mcp/register.ts";
import { InMemoryStore } from "../src/store/memory.ts";

export const LEGACY = "2025-11-25";
export const MODERN = "2026-07-28";
export const TODAY = new Date("2026-12-09T10:00:00Z");

export const SEED: Record<string, string> = {
  "profile.md": "---\nname: Alex Example\ndescription: Who Alex is and what Alex works on\n---\n- [stated] Alex Example founded Snoozly Ltd. <!-- by:claude at:2026-11-02 -->\n",
  "preferences.md": "---\nname: Preferences\ndescription: How Alex likes work done\n---\n- [stated] Alex prefers British English. <!-- by:claude at:2026-11-02 -->\n",
  "areas/snoozly.md":
    "---\nname: Snoozly\ndescription: Snoozly Ltd, the sleep app Alex runs\naliases: [Snoozly Ltd]\n---\n" +
    "- [stated] Snoozly launches on 3 March 2027. <!-- by:claude at:2026-11-02 key:snoozly.launch-date from:2026-11-02 -->\n" +
    "- [observed] Snoozly shows a weekly sleep summary. <!-- by:claude at:2026-11-20 -->\n",
  "topics/agent-lessons.md": "---\nname: Agent lessons\ndescription: Lessons from earlier agent work\n---\n- [observed] Run the tests before claiming they pass. <!-- by:claude at:2026-11-15 -->\n",
  "evals/handbacks/2026-11.jsonl": '{"schema":"markscheme.handback/v1"}\n',
};

export async function seededContext(seed: Record<string, string> = SEED): Promise<{ store: InMemoryStore; ctx: ToolContext }> {
  const store = new InMemoryStore();
  await store.seed(seed);
  return { store, ctx: { store, actor: { client: "claude-work", user: "alex" }, now: () => TODAY } };
}

export interface RpcResponse {
  status: number;
  body: { result?: Record<string, unknown>; error?: { code: number; message: string; data?: unknown } };
}

export interface RpcOptions {
  /** Protocol version: 2025-era requests send only the header; 2026-07-28 ones add the _meta envelope. */
  version?: string;
  /** Extra _meta on a 2026-07-28 request, e.g. a traceparent. */
  meta?: Record<string, unknown>;
  /** Override or drop (undefined) request headers. */
  headers?: Record<string, string | undefined>;
  /** Send the 2026-07-28 envelope regardless of version (to test envelope routing). */
  envelope?: boolean;
}

function isModern(version: string): boolean {
  return version >= MODERN;
}

/** Send one JSON-RPC request through a fresh handler, as the Worker does per request. */
export async function rpc(getContext: () => ToolContext, method: string, params: Record<string, unknown> = {}, opts: RpcOptions = {}): Promise<RpcResponse> {
  const version = opts.version ?? LEGACY;
  const envelope = opts.envelope ?? isModern(version);
  const fullParams = envelope
    ? {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientInfo": { name: "compat-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
          ...opts.meta,
        },
      }
    : params;
  const name = typeof params.name === "string" ? params.name : typeof params.uri === "string" ? params.uri : undefined;
  const headers: Record<string, string> = {
    host: "localhost",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": version,
    "mcp-method": method,
    ...(name !== undefined ? { "mcp-name": name } : {}),
  };
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    if (v === undefined) delete headers[k];
    else headers[k] = v;
  }
  const handler = createMcpHandler(() => buildServer(getContext, { version: "2.0.0-test" }));
  const res = await handler(
    new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: fullParams }) }),
    {},
    {} as ExecutionContext,
  );
  const text = await res.text();
  // 2025-era stateless responses come as one SSE event; 2026-07-28 ones as plain JSON.
  const json = text.startsWith("event:") ? text.split("\n").find((l) => l.startsWith("data: "))!.slice(6) : text;
  return { status: res.status, body: JSON.parse(json) as RpcResponse["body"] };
}

/** The result of a successful call, or a thrown error naming the JSON-RPC error. */
export function resultOf(res: RpcResponse): Record<string, unknown> {
  if (!res.body.result) throw new Error(`expected a result, got ${JSON.stringify(res.body.error)}`);
  return res.body.result;
}
