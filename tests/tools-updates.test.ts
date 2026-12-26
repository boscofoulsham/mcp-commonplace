// memory_search with other phrasings and folded outdated lines, memory_append's possible_updates, and closing the
// old line afterwards with memory_supersede. Invented data only.
import { beforeEach, describe, expect, it } from "vitest";
import { computeLineId, parseMemoryFile } from "../src/core/format.ts";
import { TOOLS } from "../src/core/tools.ts";
import { DATA_NOTICE, type ToolContext, type ToolOutput } from "../src/core/types.ts";
import { outputSchemaFor } from "../src/mcp/output-schemas.ts";
import { InMemoryStore } from "../src/store/memory.ts";

const TODAY = "2026-12-09";
const OLD = "The pillow costs 29 pounds.";
const NEW = "The pillow now costs 35 pounds.";
const OLD_ID = computeLineId(OLD, "2026-03-01");
const NEW_ID = computeLineId(NEW, TODAY);
const SHOP = `---
name: shop
description: Shop prices and stock.
aliases: []
sources: [grok]
updated: 2026-03-01
---
- [stated] ${OLD} <!-- by:grok at:2026-03-01 -->
- [stated] The pillow case costs 9 pounds. <!-- by:grok at:2026-03-01 -->
- [stated] Returns are free for 30 days. <!-- by:grok at:2026-03-01 -->
`;

let store: InMemoryStore;
let ctx: ToolContext;
let day: string;

async function call(name: string, input: Record<string, unknown>): Promise<ToolOutput> {
  const out = await TOOLS.find((t) => t.name === name)!.handler(ctx, input);
  // Every result here must also satisfy the schema clients see.
  outputSchemaFor(name).parse(out.data);
  return out;
}
const facts = async () => parseMemoryFile((await store.get("areas/shop.md"))!.content).facts;

beforeEach(async () => {
  store = new InMemoryStore();
  await store.seed({ "areas/shop.md": SHOP });
  day = TODAY;
  ctx = { store, actor: { client: "claude-code", user: "octocat" }, now: () => new Date(`${day}T10:00:00Z`) };
});

describe("memory_append possible_updates", () => {
  it("saves the line and names the one it seems to replace, with the call that closes it", async () => {
    const out = await call("memory_append", { path: "areas/shop.md", lines: ["[stated] The shop opens on Sundays.", `[stated] ${NEW}`] });
    expect(out.data?.appended).toHaveLength(2);
    expect(out.data?.possible_updates).toEqual([
      {
        index: 1,
        new_line_id: NEW_ID,
        line_id: OLD_ID,
        path: "areas/shop.md",
        line: 8,
        current_text: OLD,
        at: "2026-03-01",
        grade: "new_value",
        supersede_with: { path: "areas/shop.md", line_id: OLD_ID, new_line: `[stated] ${NEW}` },
      },
    ]);
    expect(out.data?.notice).toBe(DATA_NOTICE);
    expect(out.text).toContain(`line 1 may replace areas/shop.md:8 id:${OLD_ID}`);
    expect(out.text).toContain("memory_supersede");
    expect((await facts()).map((f) => f.text)).toContain(NEW);
  });

  it("does not doubt a stated line because of an inferred one, or a line because of an earlier fact", async () => {
    const append = async (line: string) => (await call("memory_append", { path: "areas/shop.md", lines: [line] })).data?.possible_updates;
    expect(await append("[inferred] The pillow costs 35 pounds.")).toEqual([]);
    expect(await append("[stated] The pillow costs 25 pounds. <!-- from:2025-01-01 -->")).toEqual([]);
    expect(await append("[stated] The pillow costs 36 pounds. <!-- from:2026-06-01 -->")).toHaveLength(2);
  });

  it("offers nothing when facts add up", async () => {
    await store.seed({ "areas/shop.md": `${SHOP}- [stated] Snoozly is stocked by Harlow Stores. <!-- by:grok at:2026-03-01 -->\n` });
    const out = await call("memory_append", { path: "areas/shop.md", lines: ["[stated] Snoozly is stocked by Penrose Chemists.", "[stated] Snoozly is now stocked by Tillow Homeware."] });
    expect(out.data?.possible_updates).toEqual([]);
    const found = (await call("memory_search", { query: "who is Snoozly stocked by" })).data?.results as { text: string; outdated?: unknown[] }[];
    expect(found.filter((r) => r.text.startsWith("Snoozly is"))).toHaveLength(3);
    expect(found.some((r) => r.outdated?.length)).toBe(false);
  });

  it("says when both lines may be true, and stays quiet about an exception", async () => {
    await store.seed({ "areas/shop.md": `${SHOP}- [stated] The office manager is Tom Hale. <!-- by:grok at:2026-03-01 -->\n` });
    const out = await call("memory_append", { path: "areas/shop.md", lines: ["[stated] The office manager is Sam Roe.", "[stated] The pillow costs 24 pounds for nurses."] });
    expect(out.data?.possible_updates).toMatchObject([{ index: 0, current_text: "The office manager is Tom Hale.", grade: "check" }]);
    expect(out.text).toContain('"The office manager is Tom Hale." (or both are true');
  });

  it("is empty for unrelated lines, new files and duplicates", async () => {
    expect((await call("memory_append", { path: "areas/shop.md", lines: ["[stated] The wholesale pillow costs 14 pounds."] })).data?.possible_updates).toEqual([]);
    expect((await call("memory_append", { path: "areas/new.md", lines: [`[stated] ${NEW}`] })).data?.possible_updates).toEqual([]);
    const dup = await call("memory_append", { path: "areas/shop.md", lines: [`[stated] ${OLD}`] });
    expect(dup.data).toMatchObject({ appended: [], possible_updates: [] });
    expect(dup.text).not.toContain("may replace");
  });
});

describe("a value that goes back to an earlier one", () => {
  const line = `[stated] ${OLD}`;
  const revert = async () => call("memory_append", { path: "areas/shop.md", lines: [line] });
  beforeEach(async () => {
    await call("memory_supersede", { path: "areas/shop.md", line_id: OLD_ID, new_line: `[stated] ${NEW}` });
  });

  it("is saved, names the current line, and closes it", async () => {
    day = "2026-12-20";
    const out = await revert();
    expect(out.data).toMatchObject({ skipped: [], possible_updates: [{ line_id: NEW_ID, grade: "new_value" }] });
    await call("memory_supersede", (out.data?.possible_updates as { supersede_with: Record<string, unknown> }[])[0]!.supersede_with);
    const after = await facts();
    expect(after.filter((f) => !f.until && f.text.startsWith("The pillow ") && f.text.includes("costs") && !f.text.includes("case"))).toMatchObject([{ text: OLD, supersedes: NEW_ID }]);
    // Now it is current, so it is a duplicate again.
    expect((await revert()).data?.appended).toEqual([]);
  });

  it("says which line is current when the same words were saved and closed today", async () => {
    await store.seed({ "areas/shop.md": SHOP.replace("at:2026-03-01 -->", `at:${TODAY} -->`) });
    await call("memory_supersede", { path: "areas/shop.md", line_id: computeLineId(OLD, TODAY), new_line: `[stated] ${NEW}` });
    const out = await revert();
    expect(out.data).toMatchObject({ appended: [], skipped: [expect.stringContaining(OLD)] });
    expect(out.text).toContain(`the current line is ${NEW_ID}`);
    expect(out.text).not.toContain("duplicate");
  });
});

describe("closing the old line after the append", () => {
  it("reuses the saved line: one commit, no repeat, chain linked both ways", async () => {
    const appended = await call("memory_append", { path: "areas/shop.md", lines: [`[stated] ${NEW}`] });
    const [update] = appended.data?.possible_updates as { supersede_with: Record<string, unknown> }[];
    const out = await call("memory_supersede", update!.supersede_with);
    expect(out.data).toMatchObject({ superseded: { line_id: OLD_ID, until: TODAY }, new_line: { line_id: NEW_ID } });
    const after = await facts();
    expect(after.filter((f) => f.text === NEW)).toHaveLength(1);
    expect(after.find((f) => f.id === NEW_ID)).toMatchObject({ supersedes: OLD_ID, at: TODAY, by: "claude-code" });
    expect(after.find((f) => f.id === OLD_ID)).toMatchObject({ supersededBy: NEW_ID, until: TODAY });
    expect(after).toHaveLength(4);
  });

  it("works days later too: the fact became true when it was written, not when it was linked", async () => {
    await call("memory_append", { path: "areas/shop.md", lines: [`[stated] ${NEW} <!-- key:pillow.price -->`] });
    day = "2026-12-20";
    await call("memory_supersede", { path: "areas/shop.md", line_id: OLD_ID, new_line: `[stated] ${NEW}` });
    const after = await facts();
    expect(after.filter((f) => f.text === NEW)).toHaveLength(1);
    // The saved line keeps its key, and the closed one joins it, so later writes to this key stay protected.
    expect(after.find((f) => f.id === NEW_ID)).toMatchObject({ at: TODAY, from: TODAY, key: "pillow.price" });
    expect(after.find((f) => f.id === OLD_ID)).toMatchObject({ until: TODAY, supersededBy: NEW_ID, key: "pillow.price" });
    const again = await call("memory_append", { path: "areas/shop.md", lines: ["[stated] The pillow costs 40 pounds. <!-- key:pillow.price -->"] });
    expect(again.data?.needs_supersede).toMatchObject([{ key: "pillow.price", current_line_id: NEW_ID }]);
  });

  it("reuses a line that stands above the old one, and leaves other lines in place", async () => {
    const above = `- [stated] ${NEW} <!-- by:grok at:2026-04-01 -->\n`;
    await store.seed({ "areas/shop.md": SHOP.replace("- [stated] The pillow costs", `${above}- [stated] The pillow costs`) });
    await call("memory_supersede", { path: "areas/shop.md", line_id: OLD_ID, new_line: `[stated] ${NEW}` });
    expect((await facts()).map((f) => f.text)).toEqual([OLD, NEW, "The pillow case costs 9 pounds.", "Returns are free for 30 days."]);
  });

  describe("with two older values that piled up", () => {
    const MID = "The pillow costs 31 pounds.";
    const MID_ID = computeLineId(MID, "2026-05-01");
    const seed = (key = "") => store.seed({ "areas/shop.md": `${SHOP}- [stated] ${MID} <!-- by:grok at:2026-05-01${key} -->\n` });
    const append = async (): Promise<Record<string, unknown>[]> => {
      const out = await call("memory_append", { path: "areas/shop.md", lines: [`[stated] ${NEW}`] });
      return (out.data?.possible_updates as { supersede_with: Record<string, unknown> }[]).map((u) => u.supersede_with);
    };

    it("every supersede_with works, and search then shows no old value", async () => {
      await seed();
      const calls = await append();
      expect(calls.map((c) => c.line_id)).toEqual([OLD_ID, MID_ID]);
      for (const c of calls) expect((await call("memory_supersede", c)).data).toMatchObject({ new_line: { line_id: NEW_ID } });
      const after = await facts();
      expect(after).toHaveLength(5);
      expect(after.find((f) => f.id === NEW_ID)).toMatchObject({ supersedes: OLD_ID, from: TODAY, at: TODAY, by: "claude-code" });
      for (const id of [OLD_ID, MID_ID]) expect(after.find((f) => f.id === id)).toMatchObject({ until: TODAY, supersededBy: NEW_ID });
      expect((await call("memory_search", { query: "what does the pillow cost" })).text).not.toMatch(/29 pounds|31 pounds/);
      // Closing the same line twice is still refused.
      await expect(call("memory_supersede", calls[1]!)).rejects.toMatchObject({ code: "INVALID_FORMAT" });
    });

    it("passes on the key of the second line, and works in either order", async () => {
      for (const reverse of [false, true]) {
        await seed(" key:pillow.price");
        const calls = await append();
        for (const c of reverse ? calls.reverse() : calls) await call("memory_supersede", c);
        const after = await facts();
        expect(after.filter((f) => f.text === NEW)).toMatchObject([{ id: NEW_ID, key: "pillow.price", supersedes: reverse ? MID_ID : OLD_ID }]);
        expect(after.find((f) => f.id === MID_ID)).toMatchObject({ key: "pillow.price", supersededBy: NEW_ID });
      }
    });

    it("never writes a second copy when the old lines have different keys, on any day", async () => {
      await store.seed({ "areas/shop.md": `${SHOP.replace("at:2026-03-01 -->", "at:2026-03-01 key:a.one -->")}- [stated] ${MID} <!-- by:grok at:2026-05-01 key:b.two -->\n` });
      const calls = await append();
      await call("memory_supersede", calls[0]!);
      for (const d of [TODAY, "2026-12-10"]) {
        day = d;
        await expect(call("memory_supersede", calls[1]!)).rejects.toMatchObject({ code: "INVALID_FORMAT", details: { line_id: NEW_ID, key: "a.one" } });
      }
      expect((await facts()).filter((f) => f.text === NEW)).toHaveLength(1);
    });

    it("does not move the start of a line that already replaced another", async () => {
      await seed();
      const calls = await append();
      await call("memory_supersede", calls[0]!);
      await expect(call("memory_supersede", { ...calls[1], from: "2026-12-01" })).rejects.toMatchObject({ code: "INVALID_FORMAT", details: { from: TODAY } });
    });
  });
});

describe("memory_search", () => {
  beforeEach(async () => {
    await call("memory_append", { path: "areas/shop.md", lines: [`[stated] ${NEW}`] });
  });

  it("shows the older value under the newer one, marked, in text and data", async () => {
    const out = await call("memory_search", { query: "what does the pillow cost" });
    const results = out.data?.results as { text: string; outdated?: Record<string, unknown>[]; line: number }[];
    const top = results.find((r) => r.text === NEW)!;
    expect(top.outdated).toMatchObject([{ path: "areas/shop.md", line: 8, text: OLD, line_id: OLD_ID, newer: { path: "areas/shop.md", line: top.line, line_id: NEW_ID } }]);
    expect(results.map((r) => r.text)).not.toContain(OLD);
    expect(results.map((r) => r.text)).toContain("The pillow case costs 9 pounds.");
    expect(out.text).toContain(`may be outdated, newer line: areas/shop.md:${top.line} | areas/shop.md:8 [stated] ${OLD} (at 2026-03-01) id:${OLD_ID}`);
  });

  it.each([
    ["how much is delivery", "Delivery costs 4 pounds.", "Delivery costs 9 pounds for express."],
    ["who manages the Harlow account", "Dana manages the Harlow account.", "Ivo manages the Penrose account."],
  ])("keeps a rule beside its exception, and one owner beside another: %s", async (query, a, b) => {
    await store.seed({ "areas/shop.md": `${SHOP}- [stated] ${a} <!-- by:grok at:2026-01-01 -->\n- [stated] ${b} <!-- by:grok at:2026-02-01 -->\n` });
    const out = await call("memory_search", { query });
    expect((out.data?.results as { text: string }[]).map((r) => r.text)).toEqual(expect.arrayContaining([a, b]));
    expect(out.text).not.toMatch(/may be outdated|compare with/);
  });

  it("keeps both lines when only small words differ", async () => {
    const [a, b] = ["The bus to work takes 20 minutes.", "The bus from work takes 35 minutes."];
    await store.seed({ "areas/shop.md": `${SHOP}- [stated] ${a} <!-- by:grok at:2026-01-01 -->\n- [stated] ${b} <!-- by:grok at:2026-02-01 -->\n` });
    const out = await call("memory_search", { query: "how long is the bus to work" });
    expect((out.data?.results as { text: string }[]).map((r) => r.text)).toEqual(expect.arrayContaining([a, b]));
    expect(out.text).not.toContain("may be outdated");
  });

  it("keeps a line that may still be true in its place, with the newer one to compare", async () => {
    const [tom, sam] = ["Rina's brother is Tom.", "Rina's brother is Sam."];
    await store.seed({ "areas/shop.md": `${SHOP}- [stated] ${tom} <!-- by:grok at:2026-01-01 -->\n- [stated] ${sam} <!-- by:grok at:2026-02-01 -->\n` });
    const out = await call("memory_search", { query: "brother Tom" });
    const results = out.data?.results as { text: string; compare_with?: unknown }[];
    expect(results[0]).toMatchObject({ text: tom, compare_with: { path: "areas/shop.md", line: 12, text: sam, tag: "stated", at: "2026-02-01" } });
    expect(results.find((r) => r.text === sam)?.compare_with).toBeUndefined();
    expect(out.text).toContain(`compare with newer line areas/shop.md:12 | [stated] ${sam} (at 2026-02-01)`);
    expect(out.text).toContain("or both may be true");
  });

  it("finds a differently worded line through also, and refuses too many phrasings", async () => {
    const query = "can I send something back?";
    expect((await call("memory_search", { query })).text).not.toContain("Returns are free");
    const out = await call("memory_search", { query, also: ["returns policy", "refund period"] });
    expect((out.data?.results as { text: string }[])[0]?.text).toBe("Returns are free for 30 days.");
    await expect(call("memory_search", { query, also: ["a", "b", "c", "d", "e"] })).rejects.toMatchObject({ code: "INVALID_FORMAT" });
  });
});
