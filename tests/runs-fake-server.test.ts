// scripts/fake-runs.ts: the local stand-in other projects build against. Invented data only.
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFakeServer } from "../scripts/fake-runs.ts";
import type { Run } from "../src/core/runs/types.ts";

let base: string;
let server: Awaited<ReturnType<typeof createFakeServer>>;

beforeAll(async () => {
  server = await createFakeServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("fake run server", () => {
  it("serves seeded runs in the API's shapes", async () => {
    const { runs } = (await (await fetch(`${base}/api/runs`)).json()) as { runs: Run[] };
    expect(runs.length).toBeGreaterThan(2);
    const one = (await (await fetch(`${base}/api/runs/${runs[0]!.id}`)).json()) as Record<string, unknown>;
    expect(Object.keys(one).sort()).toEqual(["events", "events_truncated", "run"]);
    expect((await fetch(`${base}/api/runs/run_missing`)).status).toBe(404);
    expect((await fetch(`${base}/api/runs?limit=0`)).status).toBe(400);
  });

  it("takes writes through /tools with the tools' own checks", async () => {
    const started = (await (await post("/tools/run_start", { title: "Try it" })).json()) as { run: Run };
    expect(started.run.status).toBe("running");
    const bad = await post("/tools/run_start", {});
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "INVALID_FORMAT" });
  });

  it("speaks MCP on /mcp", async () => {
    const res = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_list", arguments: {} } },
      { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    );
    expect(await res.text()).toContain("Snoozly launch page");
  });

  it("gives CORS to this machine's pages only", async () => {
    const local = await fetch(`${base}/api/runs`, { headers: { origin: "http://localhost:5173" } });
    expect(local.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    const other = await fetch(`${base}/api/runs`, { headers: { origin: "https://evil.example.com" } });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("runs under plain node", async () => {
    const script = fileURLToPath(new URL("../scripts/fake-runs.ts", import.meta.url));
    const child = spawn(process.execPath, [script, "0"]);
    try {
      const line = await new Promise<string>((resolve, reject) => {
        child.stdout.once("data", (d: Buffer) => resolve(d.toString()));
        child.once("exit", (code) => reject(new Error(`exited with ${code}`)));
      });
      expect(line).toContain("fake run server on");
    } finally {
      child.kill();
    }
  }, 20_000);
});
