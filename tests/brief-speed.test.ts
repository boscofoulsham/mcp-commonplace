// memory_brief on a big memory once took 2 seconds of CPU on the live server, which a Workers Free request may not use.
// The limits here are several times what the calls take on an idle machine: they catch a return to that, not a slow day.
import { describe, expect, it } from "vitest";
import { TOOLS } from "../src/core/tools.ts";
import type { ToolContext } from "../src/core/types.ts";
import { InMemoryStore } from "../src/store/memory.ts";
import { bigMemory } from "./big-memory.ts";

const files = bigMemory();
const store = new InMemoryStore();
await store.seed(files);
const ctx: ToolContext = { store, actor: { client: "speed", user: "alex" }, now: () => new Date("2026-12-26T12:00:00Z") };
const call = async (name: string, input: Record<string, unknown>): Promise<{ ms: number; text: string }> => {
  const start = process.cpuUsage();
  const out = await TOOLS.find((t) => t.name === name)!.handler(ctx, input);
  const used = process.cpuUsage(start);
  return { ms: (used.user + used.system) / 1000, text: out.text };
};
const best = async (inputs: Record<string, unknown>[]): Promise<number> => {
  let ms = Infinity;
  for (const input of inputs) ms = Math.min(ms, (await call("memory_brief", input)).ms);
  return ms;
};

describe("memory_brief on a big memory", () => {
  it("has the shape it is meant to have", () => {
    const all = Object.values(files);
    expect(all).toHaveLength(78);
    expect(all.join("").length).toBeGreaterThan(700_000);
    expect(all.join("").split("\n").length).toBeGreaterThan(3_200);
  });

  it("stays well under the CPU it used to take", async () => {
    const first = await call("memory_brief", { task: "prepare the investor update", also: ["budget and launch date", "who owns the website"] });
    expect(first.text).toContain("preferences.md");
    expect(first.ms).toBeLessThan(3_000);
    const task = (t: string) => ({ task: t, also: ["the supplier contract and its price"] });
    expect(await best(["plan the Leeds photo shoot", "check the Porto courier", "write the Ghent newsletter"].map(task))).toBeLessThan(250);
    await call("memory_append", { path: "topics/new-notes.md", lines: ["- [stated] The Cork workshop moved to 12 October 2026."], description: "New notes" });
    expect(await best([task("plan the Cork workshop")])).toBeLessThan(500);
  }, 60_000);
});
