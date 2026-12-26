// A local stand-in for the live run state of contract A, for building dashboards and agents against:
//
//   node scripts/fake-runs.ts [port]        (default 8787, listens on 127.0.0.1 only)
//
//   GET  /api/runs, /api/runs/:id     the same JSON as the Worker
//   POST /tools/run_start (etc.)      body: the tool's input; reply: its structuredContent
//   POST /mcp                         a real MCP endpoint with all the tools
//
// No sign-in: any Bearer token or none is accepted, and everyone is the same invented user. Data is in
// memory, seeded with invented Snoozly Ltd runs, and gone when the process stops.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { listQuery } from "../src/core/runs/query.ts";
import { LIMITS_RUNS as L } from "../src/core/runs/types.ts";
import { RUN_TOOLS } from "../src/core/run-tools.ts";
import { MemoryError, type ToolContext } from "../src/core/types.ts";
import { buildServer } from "../src/mcp/register.ts";
import { InMemoryStore } from "../src/store/memory.ts";
import { InMemoryRunStore } from "../src/store/runs-memory.ts";

const OWNER = 1001;
/** A dashboard under development on this machine; other web pages get no CORS headers. */
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const MAX_BODY = 100_000;
const STATUS: Record<string, number> = { NOT_FOUND: 404, TOO_LARGE: 413, UPSTREAM_ERROR: 502 };

function tool(ctx: ToolContext, name: string, input: Record<string, unknown>) {
  const def = RUN_TOOLS.find((t) => t.name === name);
  if (!def) throw new MemoryError("NOT_FOUND", `No tool called ${name}.`);
  return def.handler(ctx, input);
}

async function seed(ctx: ToolContext): Promise<void> {
  const start = async (input: Record<string, unknown>) => (await tool(ctx, "run_start", input)).data!.run as { id: string };
  const launch = await start({ title: "Snoozly launch page", repo: "snoozly/web", agent: "claude-code" });
  await tool(ctx, "run_update", { id: launch.id, event: { kind: "progress", text: "Hero section built" } });
  await tool(ctx, "run_update", {
    id: launch.id,
    event: { kind: "check", data: { claim: "The page loads on a phone", verdict: "verified", evidence: "screenshot", checker: "grok" } },
  });
  await start({
    title: "Choose the launch price",
    parent_id: launch.id,
    needs: { question: "Charge monthly or yearly?", options: ["monthly", "yearly"], url: "https://example.com/pricing" },
  });
  const tidy = await start({ title: "Tidy the sleep summary copy", repo: "snoozly/app", agent: "claude-work" });
  await tool(ctx, "run_finish", { id: tidy.id, status: "done", result: "Copy updated on every screen.", event: { kind: "handback", text: "Done." } });
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new MemoryError("TOO_LARGE", "The request body is too large.");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function createFakeServer(): Promise<Server> {
  const runs = new InMemoryRunStore();
  const ctx: ToolContext = {
    store: new InMemoryStore(),
    actor: { client: "fake", user: "alex-example", userId: OWNER },
    now: () => new Date(),
    runs,
  };
  await seed(ctx);
  const mcp = createMcpHandler(() => buildServer(() => ctx, { version: "fake" }));

  async function route(req: IncomingMessage, url: URL): Promise<Response> {
    if (url.pathname === "/mcp") {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
      const sent = req.method === "POST" ? await body(req) : undefined;
      return mcp.fetch(new Request(url, { method: req.method, headers, ...(sent === undefined ? {} : { body: sent }) }));
    }
    const name = /^\/tools\/([a-z_]+)$/.exec(url.pathname)?.[1];
    if (name && req.method === "POST") {
      let input: Record<string, unknown>;
      try {
        input = JSON.parse((await body(req)) || "{}") as Record<string, unknown>;
      } catch (err) {
        if (err instanceof MemoryError) throw err;
        throw new MemoryError("INVALID_FORMAT", "The body is not JSON.");
      }
      return Response.json((await tool(ctx, name, input)).data);
    }
    const fail = (status: number, error: string, message: string) => Response.json({ error, message }, { status });
    if (url.pathname.startsWith("/api/")) {
      if (req.method !== "GET") return fail(405, "method_not_allowed", "This API is read only.");
      const match = /^\/api\/runs(?:\/([A-Za-z0-9_-]{1,64}))?$/.exec(url.pathname);
      if (match && match[1] !== undefined) {
        const found = await runs.get(OWNER, match[1], L.maxEventsReturned);
        if (!found) return fail(404, "not_found", "No run with that id.");
        return Response.json({ run: found.run, events: found.events, events_truncated: found.truncated });
      }
      if (match) {
        const query = listQuery(url.searchParams);
        return typeof query === "string" ? fail(400, "invalid_request", query) : Response.json({ runs: await runs.list(OWNER, query) });
      }
    }
    return fail(404, "not_found", "No such resource.");
  }

  return createServer((req, res) => {
    void (async () => {
      const origin = req.headers.origin;
      const cors: Record<string, string> =
        origin && LOCAL_ORIGIN.test(origin)
          ? {
              "access-control-allow-origin": origin,
              "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name",
              "access-control-allow-methods": "GET, POST, OPTIONS",
              vary: "Origin",
            }
          : {};
      let response: Response;
      try {
        response = req.method === "OPTIONS" ? new Response(null, { status: 204 }) : await route(req, new URL(req.url ?? "/", "http://localhost"));
      } catch (err) {
        const known = err instanceof MemoryError ? err : null;
        if (!known) console.error(err);
        response = Response.json(
          { code: known?.code ?? "UPSTREAM_ERROR", message: known?.message ?? "Unexpected error.", hint: known?.hint },
          { status: known ? (STATUS[known.code] ?? 400) : 500 },
        );
      }
      res.writeHead(response.status, { ...Object.fromEntries(response.headers), "cache-control": "no-store", ...cors });
      res.end(Buffer.from(await response.arrayBuffer()));
    })();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 8787);
  (await createFakeServer()).listen(port, "127.0.0.1", () => console.log(`fake run server on http://127.0.0.1:${port}/api/runs`));
}
