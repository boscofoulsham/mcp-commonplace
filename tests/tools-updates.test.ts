// memory_search with other phrasings and similar lines that name each other, memory_append's possible_updates, and closing the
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
        grade: "check",
        supersede_with: { path: "areas/shop.md", line_id: OLD_ID, new_line: `[stated] ${NEW}`, stored_line_id: NEW_ID },
      },
    ]);
    expect(out.data?.notice).toBe(DATA_NOTICE);
    expect(out.text).toContain(`line 1 is similar to areas/shop.md:8 id:${OLD_ID}`);
    expect(out.text).toContain("If the fact changed, call memory_supersede");
    expect(out.text).toContain("If both are true, do nothing.");
    expect(out.text).not.toMatch(/outdated|out of date/);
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
    const found = (await call("memory_search", { query: "who is Snoozly stocked by" })).data?.results as { text: string; compare_with?: unknown[] }[];
    expect(found.filter((r) => r.text.startsWith("Snoozly is"))).toHaveLength(3);
    expect(found.some((r) => r.compare_with)).toBe(false);
  });

  it("asks when both lines may be true, and stays quiet about an exception", async () => {
    await store.seed({ "areas/shop.md": `${SHOP}- [stated] The office manager is Tom Hale. <!-- by:grok at:2026-03-01 -->\n` });
    const out = await call("memory_append", { path: "areas/shop.md", lines: ["[stated] The office manager is Sam Roe.", "[stated] The pillow costs 24 pounds for nurses."] });
    expect(out.data?.possible_updates).toMatchObject([{ index: 0, current_text: "The office manager is Tom Hale.", grade: "check" }]);
  });

  it("is empty for unrelated lines, new files and duplicates", async () => {
    expect((await call("memory_append", { path: "areas/shop.md", lines: ["[stated] The wholesale pillow costs 14 pounds."] })).data?.possible_updates).toEqual([]);
    expect((await call("memory_append", { path: "areas/new.md", lines: [`[stated] ${NEW}`] })).data?.possible_updates).toEqual([]);
    const dup = await call("memory_append", { path: "areas/shop.md", lines: [`[stated] ${OLD}`] });
    expect(dup.data).toMatchObject({ appended: [], possible_updates: [] });
    expect(dup.text).not.toContain("similar");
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
    expect(out.data).toMatchObject({ skipped: [], possible_updates: [{ line_id: NEW_ID, grade: "check" }] });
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

  it("works days later too, and the change is dated the day it is made", async () => {
    await call("memory_append", { path: "areas/shop.md", lines: [`[stated] ${NEW} <!-- key:pillow.price -->`] });
    day = "2026-12-20";
    await call("memory_supersede", { path: "areas/shop.md", line_id: OLD_ID, new_line: `[stated] ${NEW}`, stored_line_id: NEW_ID });
    const after = await facts();
    expect(after.filter((f) => f.text === NEW)).toHaveLength(1);
    // The saved line keeps its key, and the closed one joins it, so later writes to this key stay protected.
    expect(after.find((f) => f.id === NEW_ID)).toMatchObject({ at: TODAY, from: day, key: "pillow.price" });
    expect(after.find((f) => f.id === OLD_ID)).toMatchObject({ until: day, supersededBy: NEW_ID, key: "pillow.price" });
    const again = await call("memory_append", { path: "areas/shop.md", lines: ["[stated] The pillow costs 40 pounds. <!-- key:pillow.price -->"] });
    expect(again.data?.needs_supersede).toMatchObject([{ key: "pillow.price", current_line_id: NEW_ID }]);
  });

  const HEAD = SHOP.slice(0, SHOP.indexOf("- [stated]"));
  const GROK_ID = computeLineId(NEW, "2026-04-01");
  const old = `- [stated] ${OLD} <!-- by:grok at:2026-03-01 -->\n`;
  const next = `- [stated] ${NEW} <!-- by:grok at:2026-04-01 -->\n`;
  const between = "- [stated] Returns are free for 30 days. <!-- by:grok at:2026-03-01 -->\n";
  const change = (more: Record<string, unknown> = { stored_line_id: GROK_ID }) => call("memory_supersede", { path: "areas/shop.md", line_id: OLD_ID, new_line: `[stated] ${NEW}`, ...more });
  const content = async () => (await store.get("areas/shop.md"))!.content;
  const body = async () => (await content()).split("---\n")[2]!.trim().split("\n").map((l) => l.replace(/ <!--.*/, ""));
  const bare = (s: string) => s.trimEnd().split("\n").map((l) => l.replace(/ <!--.*/, ""));

  it("leaves a stored line where it is when it is under the same heading, or inside the old one", async () => {
    for (const text of [next + between + old, old + between + next, `${old}  ${next}`]) {
      await store.seed({ "areas/shop.md": HEAD + text });
      const out = await change();
      expect(out.text).toContain("took its place");
      expect(out.data?.new_line).not.toHaveProperty("moved_from");
      expect(await body()).toEqual(bare(text));
      expect((await facts()).find((f) => f.id === GROK_ID)).toMatchObject({ supersedes: OLD_ID, from: TODAY, at: "2026-04-01" });
    }
  });

  it.each([["below", false], ["above", true]])("moves the stored line named by id with its wrapped lines, and says from where, when it stands %s", async (_where, above) => {
    const [a, b] = [`## France\n${old}  except for staff\n`, `## Germany\n${between}${next}  and for nurses\n`];
    await store.seed({ "areas/shop.md": HEAD + (above ? b + a : a + b) });
    const out = await change();
    expect(out.text).toContain(`${GROK_ID} was moved to its place; it stood under "Germany"`);
    expect(out.data?.new_line).toMatchObject({ line_id: GROK_ID, moved_from: 'under "Germany"' });
    const [france, germany] = [bare(`${a}${next}  and for nurses`), bare(`## Germany\n${between}`)];
    expect(await body()).toEqual(above ? [...germany, ...france] : [...france, ...germany]);
  });

  it("keeps a moved line under the label of the old one, above an unindented label that follows", async () => {
    await store.seed({ "areas/shop.md": `${HEAD}**York**\n${old}**Leeds**\n${between}${next}` });
    await change();
    expect(await body()).toEqual(bare(`**York**\n${old}${next}**Leeds**\n${between}`));
  });

  it("without the id writes the new line in the old line's place, dated today, and touches no other line", async () => {
    await store.seed({ "areas/shop.md": `${HEAD}## Germany\n${old}${between}## France\n${next}` });
    const out = await change({});
    expect(out.text).toContain(`${GROK_ID} under "France"; that was left as it is`);
    expect(await body()).toEqual(bare(`## Germany\n${old}${next}${between}## France\n${next}`));
    expect(await content()).toContain(`## France\n${next}`);
    const [was, now] = await facts();
    expect(was).toMatchObject({ until: TODAY, supersededBy: now!.id });
    expect(now).toMatchObject({ at: TODAY, from: TODAY, supersedes: OLD_ID, by: "claude-code" });
  });

  it("writes the same words under two headings on one day, each with an id of its own", async () => {
    const two = "The pillow costs 31 pounds.";
    await store.seed({ "areas/shop.md": `${HEAD}## Germany\n${old}## France\n- [stated] ${two} <!-- by:grok at:2026-03-01 -->\n` });
    await change({});
    await change({ line_id: computeLineId(two, "2026-03-01") });
    const now = (await facts()).filter((f) => f.text === NEW);
    expect(now.map((f) => [f.section, f.id])).toEqual([["Germany", NEW_ID], ["France", `${NEW_ID}-2`]]);
  });

  it("closes the old line against the new value that already stands under its heading, on any day", async () => {
    const today = next.replace("2026-04-01", TODAY);
    for (const [line, id] of [[next, GROK_ID], [today, NEW_ID]]) {
      await store.seed({ "areas/shop.md": `${HEAD}## Germany\n${old}${between}${line}## France\n${next.replace("by:grok", "by:x")}` });
      const out = await change({});
      expect(out.data).toMatchObject({ new_line: { line_id: id } });
      expect(await body()).toEqual(bare(`## Germany\n${old}${between}${line}## France\n${next}`));
      const after = await facts();
      expect(after[0]).toMatchObject({ until: TODAY, supersededBy: id });
      expect(after[2]).toMatchObject({ id, supersedes: OLD_ID, from: TODAY });
    }
  });

  it("does not take a longer sentence, another tag or another key under that heading for the new value", async () => {
    for (const line of [`${next}  wholesale only\n`, next.replace("stated", "inferred"), next.replace(" -->", " key:trade.price -->")]) {
      await store.seed({ "areas/shop.md": HEAD + old.replace(" -->", " key:pillow.price -->") + line });
      const out = await change({});
      expect(out.data).toMatchObject({ new_line: { line_id: NEW_ID } });
      expect(await content()).toContain(line);
    }
  });

  it("writes the new line when the one under that heading shares its key with another current line", async () => {
    const keyed = (s: string): string => s.replace(" -->", " key:pillow.price -->");
    await store.seed({ "areas/shop.md": HEAD + old + keyed(next) + keyed(between) });
    expect((await change({})).data).toMatchObject({ new_line: { line_id: NEW_ID } });
    expect(await content()).toContain(keyed(next) + keyed(between));
  });

  it("closes several old values under two headings with the calls it offers", async () => {
    const other = (n: number, at: string): string => `- [stated] The pillow costs ${n} pounds. <!-- by:grok at:${at} -->\n`;
    await store.seed({ "areas/shop.md": `${HEAD}## Germany\n${old}## France\n${other(31, "2026-03-02")}${other(32, "2026-03-03")}` });
    const updates = (await call("memory_append", { path: "areas/shop.md", lines: [`[stated] ${NEW}`] })).data?.possible_updates as { supersede_with: Record<string, unknown> }[];
    expect(updates).toHaveLength(3);
    for (const u of updates) await call("memory_supersede", u.supersede_with);
    expect((await facts()).filter((f) => !f.until).map((f) => [f.section, f.text])).toEqual([["Germany", NEW], ["France", NEW]]);
  });

  it("refuses an id that is not a current line of that file with exactly this text", async () => {
    const closed = `- [stated] ${NEW} <!-- by:grok at:2026-04-02 until:2026-05-01 -->\n`;
    const inferred = `- [inferred] ${NEW} <!-- by:grok at:2026-04-03 -->\n`;
    await store.seed({ "areas/shop.md": HEAD + old + between + closed + inferred, "areas/other.md": HEAD + next });
    const before = await content();
    for (const [id, code, why] of [
      [GROK_ID, "NOT_FOUND", "is no line of areas/shop.md"],
      [OLD_ID, "INVALID_FORMAT", "is the line to close"],
      [computeLineId("Returns are free for 30 days.", "2026-03-01"), "INVALID_FORMAT", "has another text"],
      [computeLineId(NEW, "2026-04-02"), "INVALID_FORMAT", "is not a current line"],
      [computeLineId(NEW, "2026-04-03"), "INVALID_FORMAT", "is tagged [inferred]"],
      ["", "NOT_FOUND", "is no line of"],
    ]) await expect(change({ stored_line_id: id }), why).rejects.toMatchObject({ code, message: expect.stringContaining(why!) as string });
    expect(await content()).toBe(before);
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

  type Result = { path: string; text: string; line: number; line_id: string; at?: string; compare_with?: Record<string, unknown>[]; older_same_key?: Record<string, unknown>[] };
  const search = async (query: string, more: Record<string, unknown> = {}) => {
    const out = await call("memory_search", { query, ...more });
    return { text: out.text, results: out.data?.results as Result[] };
  };
  const shop = (...lines: string[]) => store.seed({ "areas/shop.md": SHOP + lines.map((l) => `- [stated] ${l} -->\n`).join("") });

  it("keeps both values as full results, each naming the other, with dates and no verdict", async () => {
    const { text, results } = await search("what does the pillow cost");
    const [old, now] = [OLD, NEW].map((t) => results.find((r) => r.text === t)!);
    expect(old!.compare_with).toEqual([{ age: "newer", path: "areas/shop.md", line: now!.line, text: NEW, tag: "stated", at: TODAY, line_id: NEW_ID }]);
    expect(now!.compare_with).toEqual([{ age: "older", path: "areas/shop.md", line: 8, text: OLD, tag: "stated", at: "2026-03-01", line_id: OLD_ID }]);
    expect(text).toContain(`similar line, newer: areas/shop.md:${now!.line} (at ${TODAY}); compare before relying on this`);
    expect(text).toContain("similar line, older: areas/shop.md:8 (at 2026-03-01); compare before relying on this");
    expect(text).not.toMatch(/outdated|out of date/);
    expect(results.some((r) => r.older_same_key)).toBe(false);
  });

  it("quotes the other line when it is not among the results", async () => {
    const { text, results } = await search("what does the pillow cost", { limit: 1 });
    expect(results).toHaveLength(1);
    const other = results[0]!.text === OLD ? [NEW, NEW_ID] : [OLD, OLD_ID];
    expect(text).toContain(`| [stated] ${other[0]} id:${other[1]}`);
  });

  it("shows when each fact became true, since that is what decides which is newer", async () => {
    await shop("The lamp costs 20 pounds. <!-- by:grok at:2026-05-01", "The lamp costs 25 pounds. <!-- by:grok at:2026-04-01 from:2026-06-01");
    const { text, results } = await search("lamp");
    expect(results.find((r) => r.text.includes("20"))?.compare_with).toMatchObject([{ age: "newer", from: "2026-06-01", at: "2026-04-01" }]);
    expect(text).toContain("similar line, newer: areas/shop.md:12 (from 2026-06-01, at 2026-04-01)");
  });

  it.each([
    ["how much is delivery", "Delivery costs 4 pounds.", "Delivery costs 9 pounds for express."],
    ["who manages the Harlow account", "Dana manages the Harlow account.", "Ivo manages the Penrose account."],
  ])("says nothing about a rule beside its exception, or one owner beside another: %s", async (query, a, b) => {
    await shop(`${a} <!-- by:grok at:2026-01-01`, `${b} <!-- by:grok at:2026-02-01`);
    const { text, results } = await search(query);
    expect(results.map((r) => r.text)).toEqual(expect.arrayContaining([a, b]));
    expect(text).not.toContain("similar line");
  });

  it("shows a chain of lines with one key once each, under the newest, whatever their tags", async () => {
    const memory = new InMemoryStore();
    const lines = ["[stated] The launch date is 3 March. <!-- at:2026-09-01", "[stated] The launch moved to 9 April. <!-- at:2026-10-01", "[observed] Go-live slipped to 2 May. <!-- at:2026-11-01", "[inferred] The launch is probably 20 June. <!-- at:2026-11-20"];
    await memory.seed({ "projects/lamp/overview.md": `---\nname: lamp\ndescription: d\n---\n${lines.map((l) => `- ${l} key:lamp.launch -->`).join("\n")}\n` });
    for (const limit of [1, 10]) {
      const out = await TOOLS.find((t) => t.name === "memory_search")!.handler({ store: memory, actor: { client: "c", user: "u" }, now: () => new Date("2026-12-01T00:00:00Z") }, { query: "launch date", limit });
      const { results } = out.data as { results: Result[] };
      const named = results.flatMap((r) => [r.line_id, ...[...(r.older_same_key ?? []), ...(r.compare_with ?? [])].map((l) => l.line_id)]);
      expect(new Set(named).size, `limit ${limit}`).toBe(named.length);
      expect(results.map((r) => r.text)).toEqual(["The launch is probably 20 June."]);
      expect(results[0]!.older_same_key!.map((l) => l.text)).toEqual(expect.arrayContaining(["The launch date is 3 March.", "The launch moved to 9 April."]));
    }
  });

  it("folds two current lines with one key in one file, and says that this is why", async () => {
    await shop("The rent is 900 pounds. <!-- by:grok at:2026-01-01 key:rent", "We pay 950 pounds in rent. <!-- by:grok at:2026-02-01 key:rent");
    const { text, results } = await search("rent");
    expect(results.map((r) => r.text)).toEqual(["We pay 950 pounds in rent."]);
    expect(results[0]!.older_same_key).toMatchObject([{ path: "areas/shop.md", line: 11, text: "The rent is 900 pounds.", at: "2026-01-01" }]);
    expect(text).toContain("older line with the same key in this file: areas/shop.md:11 [stated] The rent is 900 pounds. (at 2026-01-01) id:");
  });

  describe("one key in two files", () => {
    const save = async (d: string, path: string, line: string) => {
      day = d;
      await call("memory_append", { path, lines: [line], description: "Invented notes." });
      day = TODAY;
    };

    it.each([
      ["birthday", "people/tomas.md", "Tomas's birthday is 4 March.", "people/greta.md", "Greta's birthday is 9 June.", "Tomas birthday"],
      ["role", "people/tomas.md", "Tomas works at Snoozly as a designer.", "people/greta.md", "Greta works at Snoozly as a buyer.", "Tomas works at Snoozly"],
      ["email", "people/tomas.md", "Email is tomas@example.com.", "people/greta.md", "Email is greta@example.com.", "tomas email"],
      ["budget", "projects/alpha/overview.md", "The budget is 9,000 pounds.", "projects/beta/overview.md", "The budget is 400 pounds.", "alpha budget"],
      ["launch-date", "projects/alpha/overview.md", "Alpha launches on 3 March 2027.", "projects/beta/overview.md", "Beta launches on 9 May 2027.", "when does Alpha launch"],
    ])("keeps two people's or two projects' %s apart, without a note", async (key, pathA, a, pathB, b, query) => {
      await save("2026-11-01", pathA, `[stated] ${a} <!-- key:${key} -->`);
      await save("2026-12-01", pathB, `[stated] ${b} <!-- key:${key} -->`);
      const { text, results } = await search(query);
      expect(results.map((r) => r.text)).toEqual(expect.arrayContaining([a, b]));
      expect(results[0]!.text).toBe(a);
      expect(text).not.toMatch(/similar line|same key/);
    });

    it("asks about a dotted key, with both lines as results", async () => {
      await save("2026-11-01", "areas/app.md", "[stated] The app ships in spring. <!-- key:app.launch -->");
      await save("2026-12-01", "areas/plans.md", "[stated] Launch is on 3 March for the app. <!-- key:app.launch -->");
      const { results } = await search("app launch ships");
      const both = results.filter((r) => /ships|Launch/.test(r.text));
      expect(both.map((r) => r.compare_with?.[0]?.age).sort()).toEqual(["newer", "older"]);
      expect(both.some((r) => r.older_same_key)).toBe(false);
    });
  });

  it("finds a differently worded line through also, and refuses too many phrasings", async () => {
    const query = "can I send something back?";
    expect((await call("memory_search", { query })).text).not.toContain("Returns are free");
    const out = await call("memory_search", { query, also: ["returns policy", "refund period"] });
    expect((out.data?.results as { text: string }[])[0]?.text).toBe("Returns are free for 30 days.");
    await expect(call("memory_search", { query, also: ["a", "b", "c", "d", "e"] })).rejects.toMatchObject({ code: "INVALID_FORMAT" });
  });
});
