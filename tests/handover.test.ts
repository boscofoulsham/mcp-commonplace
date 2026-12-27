// The same job started in one lab's app and finished in another's (memory_brief, live runs, session saving), in both
// protocol generations. The apps are stand-ins that speak plain JSON-RPC under each app's label: no real app is run.
// Fictional data only (Snoozly Ltd, Alex Example).
import { describe, expect, it } from "vitest";
import type { ToolContext } from "../src/core/types.ts";
import type { InMemoryStore } from "../src/store/memory.ts";
import { LEGACY, MODERN, resultOf, rpc, seededContext } from "./mcp-rpc.ts";
import { STORES } from "./runs-helpers.ts";

const APPS = [
  { client: "claude-code", version: MODERN },
  { client: "chatgpt", version: LEGACY },
  { client: "gemini-cli", version: LEGACY },
];
const PAIRS = APPS.flatMap((a) => APPS.filter((b) => b !== a).map((b) => ({ from: a, to: b, name: `${a.client} to ${b.client}` })));

interface Answer {
  run: { id: string; status: string };
  events: { text: string }[];
  results: { action: string }[];
  save_id: string;
}

/** A stand-in for one app: its own label and protocol version, over the same server. */
function app(base: ToolContext, { client, version }: (typeof APPS)[number]) {
  const ctx: ToolContext = { ...base, actor: { ...base.actor, client, userId: 1001 } };
  return async (name: string, args: Record<string, unknown>) => {
    const r = resultOf(await rpc(() => ctx, "tools/call", { name, arguments: args }, { version })) as { isError?: boolean; content: { text: string }[]; structuredContent: Answer };
    expect(r.isError ?? false, r.content[0]?.text).toBe(false);
    return { text: r.content.map((c) => c.text).join("\n"), data: r.structuredContent };
  };
}

async function areaFile(store: InMemoryStore): Promise<string> {
  return (await store.get("areas/snoozly.md"))!.content;
}

describe.each(PAIRS)("$name", ({ from, to }) => {
  it("the second app picks the job up from the server alone and finishes it", async () => {
    const { store, ctx } = await seededContext();
    const base: ToolContext = { ...ctx, runs: STORES[0]!.make() };
    const before = await areaFile(store);

    const first = app(base, from);
    const { run } = (await first("run_start", { title: "Snoozly launch page", agent: from.client })).data;
    await first("run_update", { id: run.id, event: { kind: "decision", text: "The page leads with the weekly sleep summary." } });
    const save = (await first("memory_save_session", {
      facts: [{ text: "Snoozly launches on 14 April 2027.", tag: "stated", path: "areas/snoozly.md", key: "snoozly.launch-date" }],
    })).data;
    expect(save.results[0]?.action).toBe("superseded");

    const second = app(base, to);
    const brief = (await second("memory_brief", { task: "Finish the Snoozly launch page" })).text;
    expect(brief).toContain("Alex prefers British English.");
    expect(brief).toContain("Snoozly launches on 14 April 2027.");
    expect(brief).not.toContain("Snoozly launches on 3 March 2027.");
    expect(brief).toContain(run.id);
    const picked = (await second("run_list", { id: run.id })).data;
    expect(picked.events.map((e) => e.text)).toContain("The page leads with the weekly sleep summary.");
    const done = (await second("run_finish", { id: run.id, status: "done", result: "Page written with the April date." })).data;
    expect(done.run).toMatchObject({ id: run.id, status: "done", result: "Page written with the April date." });

    // The first app sees the end, and either app can take back what the other saved.
    expect((await first("run_list", { id: run.id })).data.run.status).toBe("done");
    await second("memory_undo", { save_id: save.save_id });
    expect(await areaFile(store)).toBe(before);
  });
});
