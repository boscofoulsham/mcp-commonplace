// v2 tool behaviour (DESIGN 7.2 to 7.4): memory_supersede, the append key hint, as_of and history in
// search and read, hybrid search wiring and the incremental reindex hook. Uses the real privacy filter.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeLineId } from "../src/core/format.ts";
import { TOOLS } from "../src/core/tools.ts";
import {
  DATA_NOTICE,
  MemoryError,
  type Embedder,
  type MemoryStore,
  type RetrievalDeps,
  type ToolContext,
  type ToolOutput,
  type VectorIndex,
} from "../src/core/types.ts";
import { InMemoryStore } from "../src/store/memory.ts";

const NOW = new Date("2026-12-09T10:00:00Z");
const TODAY = "2026-12-09";
const actor = { client: "claude-code", user: "octocat" };

const OLD_TEXT = "Snoozly launches on 3 March 2027.";
const NEW_TEXT = "Snoozly launches on 14 April 2027.";
const OLD_ID = computeLineId(OLD_TEXT, "2026-11-02");
const NEW_ID = computeLineId(NEW_TEXT, TODAY);
const OLD_LINE = `- [stated] ${OLD_TEXT} <!-- by:claude-personal at:2026-11-02 key:snoozly.launch-date -->`;

const SNOOZLY = `---
name: snoozly
description: Sleep tracking app; read for product questions.
aliases: []
sources: [claude-personal]
updated: 2026-11-02
---
${OLD_LINE}
- [stated] Built with Expo and Supabase. <!-- by:claude-personal at:2026-11-02 -->

## History
- [stated] Previously named Dozer.
`;

const SUPERSEDED = `---
name: snoozly
description: Sleep tracking app; read for product questions.
aliases: []
sources: [claude-personal, claude-code]
updated: ${TODAY}
---
- [stated] ${OLD_TEXT} <!-- by:claude-personal at:2026-11-02 key:snoozly.launch-date until:${TODAY} superseded_by:${NEW_ID} -->
- [stated] ${NEW_TEXT} <!-- by:claude-code at:${TODAY} key:snoozly.launch-date from:${TODAY} supersedes:${OLD_ID} -->
- [stated] Built with Expo and Supabase. <!-- by:claude-personal at:2026-11-02 -->

## History
- [stated] Previously named Dozer.
`;

const ALEX = "---\nname: Alex Example\ndescription: Co-founder.\nupdated: 2026-10-01\n---\n- [stated] Alex prefers morning meetings.\n";

let store: InMemoryStore;
let ctx: ToolContext;

function call(name: string, input: Record<string, unknown>, c: ToolContext = ctx): Promise<ToolOutput> {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t.handler(c, input);
}

async function expectCode(p: Promise<unknown>, code: string): Promise<MemoryError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(MemoryError);
    expect((e as MemoryError).code).toBe(code);
    return e as MemoryError;
  }
  throw new Error(`expected ${code}`);
}

async function contentOf(path: string): Promise<string> {
  const f = await store.get(path);
  if (!f) throw new Error(`missing ${path}`);
  return f.content;
}

function supersedeLaunch(extra: Record<string, unknown> = {}): Promise<ToolOutput> {
  return call("memory_supersede", { path: "areas/snoozly.md", key: "snoozly.launch-date", new_line: `[stated] ${NEW_TEXT}`, ...extra });
}

beforeEach(async () => {
  store = new InMemoryStore();
  await store.seed({ "areas/snoozly.md": SNOOZLY, "people/alex-example.md": ALEX });
  ctx = { store, actor, now: () => NOW };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("memory_supersede", () => {
  it("sits after memory_str_replace and is neither read-only, destructive nor idempotent", () => {
    const names = TOOLS.map((t) => t.name);
    expect(names.indexOf("memory_supersede")).toBe(names.indexOf("memory_str_replace") + 1);
    const t = TOOLS.find((x) => x.name === "memory_supersede")!;
    expect(t.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(t.description).toMatch(/memory_str_replace/);
    expect(t.description).not.toContain(String.fromCharCode(0x2014));
  });

  it("supersedes by line_id: closes the old line, inserts the new one after it, one commit", async () => {
    const out = await call("memory_supersede", { path: "areas/snoozly.md", line_id: OLD_ID, new_line: `[stated] ${NEW_TEXT}` });
    expect(await contentOf("areas/snoozly.md")).toBe(SUPERSEDED);
    expect(store.commits).toEqual([{ op: "put", path: "areas/snoozly.md", info: { tool: "memory_supersede", actor } }]);
    const version = (await store.get("areas/snoozly.md"))!.version;
    expect(out.data).toEqual({
      notice: DATA_NOTICE,
      path: "areas/snoozly.md",
      version,
      superseded: { line_id: OLD_ID, text: OLD_TEXT, until: TODAY },
      new_line: { line_id: NEW_ID, text: NEW_TEXT, key: "snoozly.launch-date" },
    });
    expect(out.text).toBe(`Superseded ${OLD_ID} in areas/snoozly.md with ${NEW_ID} (version ${version}). The old line stays as history, current until ${TODAY}.`);
  });

  it("supersedes by key with the same result, and normalises the key", async () => {
    await call("memory_supersede", { path: "areas/snoozly.md", key: " Snoozly.Launch-Date ", new_line: `- [stated] ${NEW_TEXT}` });
    expect(await contentOf("areas/snoozly.md")).toBe(SUPERSEDED);
  });

  it("refuses to supersede a line twice and names its successor", async () => {
    await supersedeLaunch();
    const err = await expectCode(call("memory_supersede", { path: "areas/snoozly.md", line_id: OLD_ID, new_line: "[stated] Snoozly launches in June." }), "INVALID_FORMAT");
    expect(err.hint).toContain(NEW_ID);
    expect(err.details).toMatchObject({ line_id: OLD_ID, superseded_by: NEW_ID });
    expect(store.commits).toHaveLength(1);
  });

  it("chains: the key now resolves to the new line", async () => {
    await supersedeLaunch();
    const out = await supersedeLaunch({ new_line: "[stated] Snoozly launches on 2 June 2027." });
    expect((out.data?.superseded as { line_id: string }).line_id).toBe(NEW_ID);
    const content = await contentOf("areas/snoozly.md");
    const thirdId = computeLineId("Snoozly launches on 2 June 2027.", TODAY);
    // The middle line keeps its link back to the first while gaining one forward to the third.
    expect(content).toContain(
      `- [stated] ${NEW_TEXT} <!-- by:claude-code at:${TODAY} key:snoozly.launch-date from:${TODAY} until:${TODAY} supersedes:${OLD_ID} superseded_by:${thirdId} -->\n`,
    );
    expect(content).toContain(`from:${TODAY} supersedes:${NEW_ID} -->`);
  });

  it("gives NOT_FOUND for an unknown key, an unknown line_id and a missing file", async () => {
    const key = await expectCode(supersedeLaunch({ key: "snoozly.price" }), "NOT_FOUND");
    expect(key.hint).toMatch(/memory_append/);
    const id = await expectCode(call("memory_supersede", { path: "areas/snoozly.md", line_id: "L00000000", new_line: "[stated] x" }), "NOT_FOUND");
    expect(id.hint).toMatch(/memory_read/);
    expect(id.details).toMatchObject({ line_id: "L00000000" });
    await expectCode(call("memory_supersede", { path: "topics/none.md", key: "a", new_line: "[stated] x" }), "NOT_FOUND");
  });

  it("gives NOT_UNIQUE with the conflicting ids when several current lines share the key", async () => {
    const second = "- [inferred] Snoozly launches in spring 2027. <!-- by:grok at:2026-11-20 key:snoozly.launch-date -->";
    await store.seed({ "areas/snoozly.md": SNOOZLY.replace(OLD_LINE, `${OLD_LINE}\n${second}`) });
    const err = await expectCode(supersedeLaunch(), "NOT_UNIQUE");
    expect(err.details).toMatchObject({ count: 2, line_ids: [OLD_ID, computeLineId("Snoozly launches in spring 2027.", "2026-11-20")] });
    expect(store.commits).toHaveLength(0);
  });

  it("requires exactly one of line_id and key", async () => {
    const both = await expectCode(supersedeLaunch({ line_id: OLD_ID }), "INVALID_FORMAT");
    expect(both.hint).toMatch(/line_id.*key/);
    await expectCode(call("memory_supersede", { path: "areas/snoozly.md", new_line: "[stated] x" }), "INVALID_FORMAT");
    await expectCode(supersedeLaunch({ key: "!!!" }), "INVALID_FORMAT");
  });

  it("refuses private data in new_line and writes nothing", async () => {
    const token = `ghp_${"Zq8w".repeat(9)}`;
    await expectCode(supersedeLaunch({ new_line: `[stated] Launch token is ${token}.` }), "PRIVACY_REFUSED");
    expect(store.commits).toHaveLength(0);
    expect(await contentOf("areas/snoozly.md")).toBe(SNOOZLY);
  });

  it("validates new_line and from", async () => {
    await expectCode(supersedeLaunch({ new_line: "Snoozly launches later." }), "INVALID_FORMAT");
    const meta = await expectCode(supersedeLaunch({ new_line: `[stated] Later. <!-- until:2027-01-01 -->` }), "INVALID_FORMAT");
    expect(meta.hint).toMatch(/until, supersedes and superseded_by/);
    await expectCode(supersedeLaunch({ from: "2026-02-30" }), "INVALID_FORMAT");
    const early = await expectCode(supersedeLaunch({ from: "2026-10-01" }), "INVALID_FORMAT");
    expect(early.details).toMatchObject({ old_start: "2026-11-02" });
    const otherKey = await expectCode(supersedeLaunch({ new_line: `[stated] ${NEW_TEXT} <!-- key:snoozly.ship-date -->` }), "INVALID_FORMAT");
    expect(otherKey.message).toContain("snoozly.ship-date");
    expect(store.commits).toHaveLength(0);
  });

  it("uses from as the change date for both lines", async () => {
    const out = await supersedeLaunch({ from: "2026-12-01" });
    const content = await contentOf("areas/snoozly.md");
    expect(content).toContain(`key:snoozly.launch-date until:2026-12-01 superseded_by:${NEW_ID} -->`);
    expect(content).toContain(`at:${TODAY} key:snoozly.launch-date from:2026-12-01 supersedes:${OLD_ID} -->`);
    expect((out.data?.superseded as { until: string }).until).toBe("2026-12-01");
  });

  it("gives an unkeyed old line the new line's key, and keeps explicit ids and indentation", async () => {
    const oldId = "Lcafe0001";
    await store.seed({
      "topics/team.md": `---\nname: team\ndescription: Team.\n---\n  - [stated] Priya Example leads design. <!-- by:grok at:2026-10-01 id:${oldId} -->\n`,
    });
    const out = await call("memory_supersede", {
      path: "topics/team.md",
      line_id: oldId,
      new_line: "[stated] Priya Example leads product. <!-- key:team.priya-role -->",
    });
    const newId = computeLineId("Priya Example leads product.", TODAY);
    const content = await contentOf("topics/team.md");
    expect(content).toContain(
      `  - [stated] Priya Example leads design. <!-- by:grok at:2026-10-01 id:${oldId} key:team.priya-role until:${TODAY} superseded_by:${newId} -->\n` +
        `  - [stated] Priya Example leads product. <!-- by:claude-code at:${TODAY} key:team.priya-role from:${TODAY} supersedes:${oldId} -->\n`,
    );
    expect(out.data?.new_line).toEqual({ line_id: newId, text: "Priya Example leads product.", key: "team.priya-role" });
  });

  it("supersedes a v1 line with no metadata or key without inventing a date for it", async () => {
    const dozerId = computeLineId("Previously named Dozer.");
    const out = await call("memory_supersede", { path: "areas/snoozly.md", line_id: dozerId, new_line: "[stated] Previously named Dozer, then Nappr." });
    const content = await contentOf("areas/snoozly.md");
    const newId = computeLineId("Previously named Dozer, then Nappr.", TODAY);
    expect(content).toContain(`- [stated] Previously named Dozer. <!-- until:${TODAY} superseded_by:${newId} -->\n`);
    expect(content).toContain(`- [stated] Previously named Dozer, then Nappr. <!-- by:claude-code at:${TODAY} from:${TODAY} supersedes:${dozerId} -->\n`);
    expect(out.data?.new_line).toEqual({ line_id: newId, text: "Previously named Dozer, then Nappr." });
  });

  it("refuses a line whose id would change, and a fact already written today", async () => {
    const odd = "- [stated] Launch is in March <!-- note --> stays.";
    await store.seed({ "topics/odd.md": `---\nname: odd\ndescription: Odd.\n---\n${odd}\n` });
    const oddId = computeLineId("Launch is in March <!-- note --> stays.");
    const err = await expectCode(call("memory_supersede", { path: "topics/odd.md", line_id: oddId, new_line: "[stated] Launch is in April." }), "INVALID_FORMAT");
    expect(err.hint).toMatch(/memory_str_replace/);

    await supersedeLaunch();
    const again = await expectCode(call("memory_supersede", { path: "areas/snoozly.md", line_id: NEW_ID, new_line: `[stated] ${NEW_TEXT}` }), "INVALID_FORMAT");
    expect(again.details).toMatchObject({ line_id: NEW_ID });
    expect(store.commits).toHaveLength(1);
  });

  it("refuses a line that already has an end date", async () => {
    const ended = "- [stated] Beta is open. <!-- by:grok at:2026-01-01 until:2026-06-01 -->";
    await store.seed({ "topics/beta.md": `---\nname: beta\ndescription: Beta.\n---\n${ended}\n` });
    const err = await expectCode(
      call("memory_supersede", { path: "topics/beta.md", line_id: computeLineId("Beta is open.", "2026-01-01"), new_line: "[stated] Beta is closed." }),
      "INVALID_FORMAT",
    );
    expect(err.details).toMatchObject({ until: "2026-06-01" });
  });

  it("re-reads and retries on a concurrent write, keeping both changes", async () => {
    let interfered = false;
    const racing: MemoryStore = {
      snapshot: (o) => store.snapshot(o),
      get: async (p) => {
        const f = await store.get(p);
        if (!interfered && f) {
          interfered = true;
          await store.put(p, `${f.content}- [stated] Concurrent fact.\n`, f.version, { tool: "memory_append", actor: { client: "grok", user: "octocat" } });
        }
        return f;
      },
      put: (p, c, v, i) => store.put(p, c, v, i),
      delete: (p, v, i) => store.delete(p, v, i),
    };
    const raced = await call(
      "memory_supersede",
      { path: "areas/snoozly.md", key: "snoozly.launch-date", new_line: `[stated] ${NEW_TEXT}` },
      { ...ctx, store: racing },
    );
    const content = await contentOf("areas/snoozly.md");
    expect(content).toContain("- [stated] Concurrent fact.");
    expect(content).toContain(`superseded_by:${NEW_ID}`);
    expect(store.commits.map((c) => c.info.tool)).toEqual(["memory_append", "memory_supersede"]);
    expect(raced.data?.version).toBe((await store.get("areas/snoozly.md"))!.version);
  });
});

describe("memory_append key hint", () => {
  const LATER = "[stated] Snoozly launches on 1 May 2027. <!-- key:snoozly.launch-date -->";

  it("holds back a line whose key already has a current value, without committing", async () => {
    const out = await call("memory_append", { path: "areas/snoozly.md", lines: [LATER] });
    expect(store.commits).toHaveLength(0);
    expect(await contentOf("areas/snoozly.md")).toBe(SNOOZLY);
    expect(out.data).toMatchObject({
      appended: [],
      skipped: [],
      needs_supersede: [{ index: 0, key: "snoozly.launch-date", current_line_id: OLD_ID, current_text: OLD_TEXT }],
      version: (await store.get("areas/snoozly.md"))!.version,
    });
    expect(out.text).toContain(
      `Line 0 was not written: snoozly.launch-date already has a current value (${OLD_ID}). Call memory_supersede with line_id ${OLD_ID} to replace it.`,
    );
  });

  it("writes the other lines of a mixed batch", async () => {
    const out = await call("memory_append", { path: "areas/snoozly.md", lines: ["[stated] Uses RevenueCat for billing.", LATER] });
    expect(store.commits).toHaveLength(1);
    const content = await contentOf("areas/snoozly.md");
    expect(content).toContain("- [stated] Uses RevenueCat for billing.");
    expect(content).not.toContain("1 May 2027");
    expect(out.data?.appended).toHaveLength(1);
    expect(out.data?.needs_supersede).toEqual([{ index: 1, key: "snoozly.launch-date", current_line_id: OLD_ID, current_text: OLD_TEXT }]);
    expect(out.text).toMatch(/^Appended 1 line to areas\/snoozly\.md \(version [0-9a-f]+\)\. Line 1 was not written/);
  });

  it("gives the hint to the second of two same-key lines in one batch", async () => {
    const first = "[stated] Snoozly Pro costs 4 pounds a month. <!-- key:snoozly.price -->";
    const second = "[stated] Snoozly Pro costs 5 pounds a month. <!-- key:snoozly.price -->";
    const out = await call("memory_append", { path: "areas/snoozly.md", lines: [first, second] });
    expect(out.data?.needs_supersede).toEqual([
      { index: 1, key: "snoozly.price", current_line_id: computeLineId("Snoozly Pro costs 4 pounds a month.", TODAY), current_text: "Snoozly Pro costs 4 pounds a month." },
    ]);
    const content = await contentOf("areas/snoozly.md");
    expect(content).toContain(`- [stated] Snoozly Pro costs 4 pounds a month. <!-- by:claude-code at:${TODAY} key:snoozly.price -->`);
    expect(content).not.toContain("5 pounds");
  });

  it("does the same when the file is created by the append", async () => {
    const out = await call("memory_append", {
      path: "topics/pricing.md",
      lines: ["[stated] Annual plan is 30 pounds. <!-- key:pricing.annual -->", "[stated] Annual plan is 35 pounds. <!-- key:pricing.annual -->"],
    });
    expect(out.data).toMatchObject({ created: true });
    expect((out.data?.needs_supersede as unknown[]).length).toBe(1);
    expect(await contentOf("topics/pricing.md")).not.toContain("35 pounds");
  });

  it("keeps v1 duplicate handling for exact duplicates that carry a key", async () => {
    const out = await call("memory_append", { path: "areas/snoozly.md", lines: [`[stated] ${OLD_TEXT} <!-- key:snoozly.launch-date -->`] });
    expect(out.data).toMatchObject({ appended: [], needs_supersede: [] });
    expect((out.data?.skipped as string[]).length).toBe(1);
    expect(out.text).toContain("Nothing appended: all 1 line is a duplicate");
  });

  // v2 security fix: append no longer writes history lines (until:), so a keyed line is always
  // current and always checked; see tests/tools-v2-security.test.ts.
  it("points at the new line after a supersede", async () => {
    await supersedeLaunch();
    const out = await call("memory_append", { path: "areas/snoozly.md", lines: [LATER] });
    expect((out.data?.needs_supersede as Array<{ current_line_id: string }>)[0]?.current_line_id).toBe(NEW_ID);
    expect(out.data?.notice).toBe(DATA_NOTICE);
  });
});

describe("memory_search temporal and hybrid", () => {
  it("returns only the current value today, with ids and key", async () => {
    await supersedeLaunch();
    const out = await call("memory_search", { query: "Snoozly launch" });
    const results = out.data?.results as Array<Record<string, unknown>>;
    const launch = results.filter((r) => String(r.text).includes("launches"));
    expect(launch.map((r) => r.line_id)).toEqual([NEW_ID]);
    expect(launch[0]).toMatchObject({
      path: "areas/snoozly.md",
      line: 9,
      id: `areas/snoozly.md#${NEW_ID}`,
      key: "snoozly.launch-date",
      tag: "stated",
      at: TODAY,
      stale: false,
    });
    expect((launch[0]!.channels as Record<string, { rank: number }>).lexical?.rank).toBeGreaterThan(0);
    expect(out.data).toMatchObject({ mode: "lexical", channels: ["lexical"], as_of: TODAY });
    expect(out.text).toContain(`areas/snoozly.md:9 [stated] ${NEW_TEXT} (at ${TODAY}) (version `);
    expect(out.text).toContain(` id:${NEW_ID}`);
    expect(out.text).not.toContain(OLD_TEXT);
  });

  it("answers as_of a date before the supersede with the old value", async () => {
    await supersedeLaunch();
    const out = await call("memory_search", { query: "Snoozly launch", as_of: "2026-12-01" });
    const ids = (out.data?.results as Array<{ line_id: string }>).map((r) => r.line_id);
    expect(ids).toContain(OLD_ID);
    expect(ids).not.toContain(NEW_ID);
    expect(out.data?.as_of).toBe("2026-12-01");
    expect(out.text).toContain("as of 2026-12-01");
    const old = (out.data?.results as Array<Record<string, unknown>>).find((r) => r.line_id === OLD_ID);
    expect(old).toMatchObject({ until: TODAY, superseded_by: NEW_ID });
  });

  it("shows superseded lines with include_history, marked in the text", async () => {
    await supersedeLaunch();
    const out = await call("memory_search", { query: "Snoozly launch", include_history: true });
    const ids = (out.data?.results as Array<{ line_id: string }>).map((r) => r.line_id);
    expect(ids).toEqual(expect.arrayContaining([OLD_ID, NEW_ID]));
    expect(out.text).toContain(`id:${OLD_ID} (superseded by ${NEW_ID})`);
  });

  it("keeps the v1 no-match message and refuses a bad as_of", async () => {
    const out = await call("memory_search", { query: "zebra" });
    expect(out.text).toBe(`${DATA_NOTICE}\nNo matches for "zebra". Try fewer or different words, or memory_list to browse.`);
    await expectCode(call("memory_search", { query: "launch", as_of: "2026-13-01" }), "INVALID_FORMAT");
    await expectCode(call("memory_search", { query: "launch", mode: "dense" }), "INVALID_FORMAT");
  });

  describe("with a fake embedder and vector index", () => {
    let embedCalls: number;
    let deps: RetrievalDeps;

    beforeEach(async () => {
      embedCalls = 0;
      const version = (await store.get("areas/snoozly.md"))!.version;
      const docId = `areas/snoozly.md#${OLD_ID}`;
      const embedder: Embedder = {
        model: "test/fake",
        dimensions: 2,
        embed: async (texts) => {
          embedCalls++;
          return texts.map(() => new Float32Array([1, 0]));
        },
      };
      // A stand-in for semantic search: whatever the query, the launch-date line is nearest.
      const index: VectorIndex = {
        upsert: async () => {},
        deleteByIds: async () => {},
        idsForPath: async () => [`${docId}@${version}`],
        query: async () => [{ id: `${docId}@${version}`, score: 0.92, docId }],
      };
      deps = { embedder, index };
    });

    it("defaults to hybrid and finds a fact that shares no words with the query", async () => {
      const out = await call("memory_search", { query: "when do we ship" }, { ...ctx, retrieval: deps });
      expect(out.data?.mode).toBe("hybrid");
      expect(out.data?.channels).toContain("dense");
      const first = (out.data?.results as Array<Record<string, unknown>>)[0];
      expect(first).toMatchObject({ line_id: OLD_ID, id: `areas/snoozly.md#${OLD_ID}` });
      expect((first!.channels as Record<string, { rank: number; score: number }>).dense).toEqual({ rank: 1, score: expect.any(Number) });
      expect(embedCalls).toBeGreaterThan(0);
    });

    it("uses keywords only in lexical mode", async () => {
      const out = await call("memory_search", { query: "when do we ship", mode: "lexical" }, { ...ctx, retrieval: deps });
      expect(out.data?.mode).toBe("lexical");
      expect(out.data?.channels).toEqual(["lexical"]);
      expect(out.data?.count).toBe(0);
      expect(embedCalls).toBe(0);
    });
  });
});

describe("memory_read facts and as_of", () => {
  it("reads a v1 file exactly as before, with every fact current", async () => {
    const out = await call("memory_read", { path: "people/alex-example.md" });
    const version = (await store.get("people/alex-example.md"))!.version;
    expect(out.text).toBe(
      [
        DATA_NOTICE,
        `people/alex-example.md (version ${version})`,
        "lines 1-6 of 6",
        "1| ---",
        "2| name: Alex Example",
        "3| description: Co-founder.",
        "4| updated: 2026-10-01",
        "5| ---",
        "6| - [stated] Alex prefers morning meetings.",
      ].join("\n"),
    );
    expect(out.data?.facts).toEqual([{ line: 6, id: computeLineId("Alex prefers morning meetings."), tag: "stated", current: true }]);
    expect(out.data?.as_of).toBe(TODAY);
  });

  it("marks superseded lines and reports facts metadata", async () => {
    await supersedeLaunch();
    const out = await call("memory_read", { path: "areas/snoozly.md" });
    expect(out.text).toContain(`superseded_by:${NEW_ID} -->  [not current on ${TODAY}: superseded by ${NEW_ID}]`);
    expect(out.text).toContain(`supersedes:${OLD_ID} -->\n`);
    const facts = out.data?.facts as Array<Record<string, unknown>>;
    expect(facts[0]).toEqual({
      line: 8,
      id: OLD_ID,
      tag: "stated",
      key: "snoozly.launch-date",
      until: TODAY,
      superseded_by: NEW_ID,
      current: false,
    });
    expect(facts[1]).toEqual({
      line: 9,
      id: NEW_ID,
      tag: "stated",
      key: "snoozly.launch-date",
      from: TODAY,
      supersedes: OLD_ID,
      current: true,
    });
  });

  it("answers as_of an earlier date: the old line is current and the new one has not started", async () => {
    await supersedeLaunch();
    const out = await call("memory_read", { path: "areas/snoozly.md", as_of: "2026-12-01" });
    expect(out.text).toContain(`supersedes:${OLD_ID} -->  [not current on 2026-12-01: starts ${TODAY}]`);
    expect(out.text).toContain(`superseded_by:${NEW_ID} -->\n`);
    const facts = out.data?.facts as Array<{ id: string; current: boolean }>;
    expect(facts.slice(0, 2).map((f) => f.current)).toEqual([true, false]);
  });

  it("treats a hand-written superseded_by without until as ended on every date, as search does", async () => {
    const a = "- [stated] Office is in Leeds. <!-- by:grok at:2026-01-01 superseded_by:Lbeef0002 -->";
    const b = "- [stated] Office is in York. <!-- by:grok at:2026-12-05 id:Lbeef0002 supersedes:Lfeed0001 -->";
    const c = "- [stated] Desk is by the window. <!-- by:grok at:2026-01-01 superseded_by:Lmissing1 -->";
    await store.seed({ "topics/office.md": `---\nname: office\ndescription: Office.\n---\n${a}\n${b}\n${c}\n` });
    const before = await call("memory_read", { path: "topics/office.md", as_of: "2026-12-01" });
    expect((before.data?.facts as Array<{ current: boolean }>).map((f) => f.current)).toEqual([false, false, false]);
    expect(before.text).toContain("[not current on 2026-12-01: superseded by Lbeef0002]");
    const after = await call("memory_read", { path: "topics/office.md", as_of: "2026-12-06" });
    expect((after.data?.facts as Array<{ current: boolean }>).map((f) => f.current)).toEqual([false, true, false]);
    expect(after.text).toContain("[not current on 2026-12-06: superseded by Lbeef0002]");
    expect(after.text).toContain("[not current on 2026-12-06: superseded by Lmissing1]");
  });

  it("limits facts to the lines shown and refuses a bad as_of", async () => {
    const out = await call("memory_read", { path: "areas/snoozly.md", offset: 9, limit: 2 });
    expect((out.data?.facts as Array<{ line: number }>).map((f) => f.line)).toEqual([9]);
    await expectCode(call("memory_read", { path: "areas/snoozly.md", as_of: "09-12-2026" }), "INVALID_FORMAT");
  });
});

describe("incremental reindex hook", () => {
  let onWrite: ReturnType<typeof vi.fn<NonNullable<RetrievalDeps["onWrite"]>>>;

  beforeEach(() => {
    onWrite = vi.fn<NonNullable<RetrievalDeps["onWrite"]>>(async () => {});
    ctx = { ...ctx, retrieval: { onWrite } };
  });

  async function expectLastWrite(path: string): Promise<void> {
    const f = await store.get(path);
    expect(onWrite).toHaveBeenLastCalledWith({ path, content: f!.content, version: f!.version });
  }

  it("is called after append, write, str_replace, supersede and delete", async () => {
    await call("memory_append", { path: "topics/tea.md", lines: ["[stated] Earl Grey."] });
    await expectLastWrite("topics/tea.md");
    await call("memory_write", { path: "topics/tea.md", content: "- [stated] Assam.\n", version: (await store.get("topics/tea.md"))!.version });
    await expectLastWrite("topics/tea.md");
    await call("memory_str_replace", { path: "topics/tea.md", old: "Assam", new: "Darjeeling", version: (await store.get("topics/tea.md"))!.version });
    await expectLastWrite("topics/tea.md");
    await supersedeLaunch();
    await expectLastWrite("areas/snoozly.md");
    await call("memory_delete", { path: "topics/tea.md", version: (await store.get("topics/tea.md"))!.version });
    expect(onWrite).toHaveBeenLastCalledWith({ path: "topics/tea.md", content: null, version: null });
    expect(onWrite).toHaveBeenCalledTimes(5);
  });

  it("is not called when nothing is committed, or for eval logs", async () => {
    await call("memory_append", { path: "areas/snoozly.md", lines: [`[stated] ${OLD_TEXT}`] });
    await expectCode(call("memory_delete", { path: "areas/snoozly.md", version: "stale" }), "VERSION_CONFLICT");
    await call("log_outcome", { handback_id: "hb_2026-12-01_abc123", kind: "accepted" });
    expect(onWrite).not.toHaveBeenCalled();
  });

  it("never fails the write when indexing throws, and logs no content", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    onWrite.mockRejectedValue(new Error("Vectorize unavailable"));
    const out = await call("memory_append", { path: "topics/tea.md", lines: ["[stated] Earl Grey."] });
    expect(out.data?.created).toBe(true);
    expect(await store.get("topics/tea.md")).not.toBeNull();
    expect(errors).toHaveBeenCalledTimes(1);
    const message = String(errors.mock.calls[0]?.[0]);
    expect(message).toContain("topics/tea.md");
    expect(message).toContain("Vectorize unavailable");
    expect(message).not.toContain("Earl Grey");
  });
});
