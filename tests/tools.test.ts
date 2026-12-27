import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { InMemoryStore } from "../src/store/memory.ts";
import { DATA_NOTICE, LIMITS, MemoryError, type MemoryStore, type ToolContext, type ToolOutput } from "../src/core/types.ts";

vi.mock("../src/core/privacy.ts", () => ({ assertNoPrivateData: vi.fn() }));

const { assertNoPrivateData } = await import("../src/core/privacy.ts");
const { TOOLS } = await import("../src/core/tools.ts");
const privacy = vi.mocked(assertNoPrivateData);

const NOW = new Date("2026-12-05T10:00:00Z");
const actor = { client: "claude-code", user: "octocat" };

const SNOOZLY = `---
name: snoozly
description: Sleep tracking app; read for product questions.
aliases: [Dozer]
sources: [claude-personal]
updated: 2026-12-01
custom_key: keep me
---
- [stated] Built with Expo and Supabase. <!-- by:claude-personal at:2026-12-01 -->
- [inferred] Free tier first. <!-- by:claude-work at:2026-08-01 -->

## History
- [stated] Previously named Dozer.
`;

let store: InMemoryStore;
let ctx: ToolContext;

function tool(name: string) {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

function call(name: string, input: Record<string, unknown>, c: ToolContext = ctx): Promise<ToolOutput> {
  return tool(name).handler(c, input);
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

async function versionOf(path: string): Promise<string> {
  const f = await store.get(path);
  if (!f) throw new Error(`missing ${path}`);
  return f.version;
}

beforeEach(async () => {
  privacy.mockReset();
  store = new InMemoryStore();
  await store.seed({
    "areas/snoozly.md": SNOOZLY,
    "people/alex-example.md": "---\nname: Alex Example\ndescription: Co-founder.\nupdated: 2025-01-01\n---\n- [stated] Alex prefers morning meetings.\n",
    "evals/handbacks/2026-11.jsonl": "{}\n",
    "README.md": "not memory\n",
  });
  ctx = { store, actor, now: () => NOW };
});

describe("tool definitions", () => {
  // v2: memory_supersede is a tenth tool, inserted after memory_str_replace (DESIGN 7.3).
  // v3: new tools go after log_outcome, memory_brief behind the run tools, so the older order never changes.
  it("defines every tool with zod object schemas and described fields", () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      "memory_list",
      "memory_read",
      "memory_search",
      "memory_write",
      "memory_append",
      "memory_str_replace",
      "memory_supersede",
      "memory_delete",
      "log_handback",
      "log_outcome",
      "run_start",
      "run_update",
      "run_finish",
      "run_list",
      "memory_brief",
      "memory_save_document",
      "memory_read_document",
      "memory_delete_document",
      "memory_request_upload",
      "memory_complete_upload",
      "memory_get_file",
      "memory_delete_file",
      "memory_clean_up_files",
      "memory_save_session",
      "memory_undo",
    ]);
    for (const t of TOOLS) {
      expect(t.inputSchema).toBeInstanceOf(z.ZodObject);
      const shape = (t.inputSchema as z.ZodObject).shape as Record<string, z.ZodType>;
      for (const [key, field] of Object.entries(shape)) {
        expect(field.description, `${t.name}.${key}`).toBeTruthy();
      }
      expect(t.description.length).toBeGreaterThan(80);
      expect(t.title).toBeTruthy();
    }
  });

  it("uses no em dashes and steers models towards memory", () => {
    const all = TOOLS.map((t) => t.description).join("\n");
    expect(all).not.toContain("\u2014");
    expect(tool("memory_search").description).toMatch(/start of every task/);
    expect(tool("memory_append").description).toMatch(/\[stated\].*\[inferred\].*\[observed\]/s);
  });

  it("marks read-only tools", () => {
    expect(tool("memory_read").annotations.readOnlyHint).toBe(true);
    expect(tool("memory_write").annotations.readOnlyHint).toBe(false);
    expect(tool("memory_delete").annotations.destructiveHint).toBe(true);
  });

  it("rejects bad input with INVALID_FORMAT", async () => {
    await expectCode(call("memory_read", {}), "INVALID_FORMAT");
    await expectCode(call("memory_search", { query: 3 }), "INVALID_FORMAT");
  });
});

describe("memory_list", () => {
  it("lists memory files only, with metadata and the data notice", async () => {
    const out = await call("memory_list", {});
    expect(out.text.startsWith(DATA_NOTICE)).toBe(true);
    const files = out.data?.files as Array<Record<string, unknown>>;
    expect(files.map((f) => f.path)).toEqual(["areas/snoozly.md", "people/alex-example.md"]);
    expect(files[0]).toMatchObject({
      name: "snoozly",
      description: "Sleep tracking app; read for product questions.",
      version: await versionOf("areas/snoozly.md"),
      updated: "2026-12-01",
      facts: 3,
      stale: false,
    });
    expect(files[1]).toMatchObject({ stale: true });
    expect(out.text).toContain("areas/snoozly.md (version ");
    expect(out.text).toContain("| STALE");
  });

  it("filters by prefix and stale_only", async () => {
    const byPrefix = await call("memory_list", { prefix: "people/" });
    expect((byPrefix.data?.files as unknown[]).length).toBe(1);
    const stale = await call("memory_list", { stale_only: true });
    expect((stale.data?.files as Array<{ path: string }>).map((f) => f.path)).toEqual(["people/alex-example.md"]);
  });

  it("rejects bad and eval prefixes", async () => {
    await expectCode(call("memory_list", { prefix: "../" }), "INVALID_PATH");
    await expectCode(call("memory_list", { prefix: "evals/" }), "INVALID_PATH");
  });
});

describe("memory_read", () => {
  it("returns the notice, header with version and numbered lines", async () => {
    const out = await call("memory_read", { path: "areas/snoozly.md" });
    const v = await versionOf("areas/snoozly.md");
    const lines = out.text.split("\n");
    expect(lines[0]).toBe(DATA_NOTICE);
    expect(lines[1]).toBe(`areas/snoozly.md (version ${v})`);
    expect(out.text).toContain(" 1| ---");
    expect(out.text).toContain(" 9| - [stated] Built with Expo");
    expect(out.text).not.toContain("more lines");
    expect(out.data).toMatchObject({ path: "areas/snoozly.md", version: v, total_lines: 13, offset: 1, last_line: 13 });
    expect((out.data?.frontmatter as { extra: unknown }).extra).toEqual({ custom_key: "keep me" });
  });

  it("paginates with offset and limit", async () => {
    const first = await call("memory_read", { path: "areas/snoozly.md", limit: 5 });
    expect(first.text).toContain("[more lines: call again with offset 6]");
    expect(first.data?.next_offset).toBe(6);
    const second = await call("memory_read", { path: "areas/snoozly.md", offset: 6, limit: 100 });
    expect(second.text).toContain("lines 6-13 of 13");
    expect(second.text).not.toContain("more lines");
    const beyond = await call("memory_read", { path: "areas/snoozly.md", offset: 99 });
    expect(beyond.text).toContain("No lines at offset 99");
  });

  it("truncates to the result size limit", async () => {
    const big = Array.from({ length: 300 }, (_, i) => `- [stated] fact ${i} ${"x".repeat(200)}`).join("\n");
    await store.seed({ "topics/big.md": `---\nname: big\n---\n${big}\n` });
    const out = await call("memory_read", { path: "topics/big.md", limit: 5000 });
    expect(out.text.length).toBeLessThanOrEqual(LIMITS.maxResultChars);
    expect(out.text).toMatch(/\[more lines: call again with offset \d+\]$/);
  });

  it("errors on missing files, bad paths and eval paths", async () => {
    await expectCode(call("memory_read", { path: "topics/nothing.md" }), "NOT_FOUND");
    await expectCode(call("memory_read", { path: "../etc/passwd" }), "INVALID_PATH");
    await expectCode(call("memory_read", { path: "evals/handbacks/2026-11.jsonl" }), "INVALID_PATH");
  });
});

describe("memory_search", () => {
  it("returns ranked results with notice, path:line, version and stale marker", async () => {
    const out = await call("memory_search", { query: "free tier" });
    expect(out.text.startsWith(DATA_NOTICE)).toBe(true);
    const v = await versionOf("areas/snoozly.md");
    expect(out.text).toContain(`1. areas/snoozly.md:10 [inferred] Free tier first. (at 2026-08-01) (version ${v}) STALE`);
    expect(out.data?.count).toBe(1);
  });

  it("reports no matches politely and respects prefix", async () => {
    const out = await call("memory_search", { query: "zebra" });
    expect(out.text).toContain("No matches");
    const pre = await call("memory_search", { query: "morning", prefix: "areas/" });
    expect(pre.data?.count).toBe(0);
  });
});

describe("memory_write", () => {
  it("creates a file, stamping updated and sources, and records the commit", async () => {
    const out = await call("memory_write", {
      path: "topics/tea.md",
      content: "---\nname: tea\ndescription: Read for drinks.\nzz: 1\n---\n## Likes\n- [stated] Earl Grey.\n",
    });
    expect(out.data).toMatchObject({ path: "topics/tea.md", created: true });
    const f = await store.get("topics/tea.md");
    expect(f?.content).toBe(
      "---\nname: tea\ndescription: Read for drinks.\naliases: []\nsources: [claude-code]\nupdated: 2026-12-05\nzz: 1\n---\n## Likes\n- [stated] Earl Grey.\n",
    );
    expect(out.data?.version).toBe(f?.version);
    expect(store.commits.at(-1)).toEqual({ op: "put", path: "topics/tea.md", info: { tool: "memory_write", actor } });
    expect(privacy).toHaveBeenCalledWith(f?.content, { path: "topics/tea.md" });
  });

  it("fills defaults when frontmatter is missing", async () => {
    await call("memory_write", { path: "topics/tea.md", content: "- [stated] Earl Grey.\n" });
    const f = await store.get("topics/tea.md");
    expect(f?.content).toContain("name: tea\ndescription: \"TODO: describe when to read this file\"");
  });

  it("overwrites with the right version", async () => {
    const v = await versionOf("areas/snoozly.md");
    const out = await call("memory_write", { path: "areas/snoozly.md", content: SNOOZLY.replace("Free tier first.", "Paid only."), version: v });
    expect(out.data?.created).toBe(false);
    const f = await store.get("areas/snoozly.md");
    expect(f?.content).toContain("Paid only.");
    expect(f?.content).toContain("sources: [claude-personal, claude-code]");
    expect(f?.content).toContain("custom_key: keep me");
  });

  it("requires a version when the file exists (ALREADY_EXISTS with current)", async () => {
    const err = await expectCode(call("memory_write", { path: "areas/snoozly.md", content: SNOOZLY }), "ALREADY_EXISTS");
    expect(err.details?.current).toBe(await versionOf("areas/snoozly.md"));
    expect(err.hint).toMatch(/version/);
  });

  it("rejects a stale version (VERSION_CONFLICT with current)", async () => {
    const err = await expectCode(call("memory_write", { path: "areas/snoozly.md", content: SNOOZLY, version: "abc" }), "VERSION_CONFLICT");
    expect(err.details?.current).toBe(await versionOf("areas/snoozly.md"));
  });

  it("gives NOT_FOUND when overwriting a missing file", async () => {
    await expectCode(call("memory_write", { path: "topics/none.md", content: "- [stated] x\n", version: "abc" }), "NOT_FOUND");
  });

  it("rejects untagged facts, bad YAML, oversize content and bad paths", async () => {
    await expectCode(call("memory_write", { path: "topics/a.md", content: "- untagged\n" }), "INVALID_FORMAT");
    await expectCode(call("memory_write", { path: "topics/a.md", content: "---\nname: [x\n---\n" }), "INVALID_FORMAT");
    await expectCode(call("memory_write", { path: "topics/a.md", content: `- [stated] ${"x".repeat(1000)}\n`.repeat(70) }), "TOO_LARGE");
    await expectCode(call("memory_write", { path: "topics/A.md", content: "- [stated] x\n" }), "INVALID_PATH");
    await expectCode(call("memory_write", { path: "evals/handbacks/2026-12.jsonl", content: "{}" }), "INVALID_PATH");
  });

  it("refuses private data and writes nothing", async () => {
    privacy.mockImplementation(() => {
      throw new MemoryError("PRIVACY_REFUSED", "Refused: secret (github-token).");
    });
    await expectCode(call("memory_write", { path: "topics/a.md", content: "- [stated] token\n" }), "PRIVACY_REFUSED");
    expect(await store.get("topics/a.md")).toBeNull();
  });

  it("passes store errors such as UPSTREAM_ERROR and RATE_LIMITED through", async () => {
    for (const code of ["UPSTREAM_ERROR", "RATE_LIMITED"] as const) {
      const failing: MemoryStore = {
        ...store,
        snapshot: () => store.snapshot(),
        get: (p) => store.get(p),
        delete: (p, v, i) => store.delete(p, v, i),
        put: async () => {
          throw new MemoryError(code, "GitHub said no");
        },
      };
      await expectCode(call("memory_write", { path: "topics/a.md", content: "- [stated] x\n" }, { ...ctx, store: failing }), code);
    }
  });
});

describe("memory_append", () => {
  it("appends normalised lines before the History section", async () => {
    const out = await call("memory_append", { path: "areas/snoozly.md", lines: ["[stated] Launch in spring.", "- [observed] Crash rate fell."] });
    const f = await store.get("areas/snoozly.md");
    expect(f?.content).toContain(
      "- [inferred] Free tier first. <!-- by:claude-work at:2026-08-01 -->\n" +
        "- [stated] Launch in spring. <!-- by:claude-code at:2026-12-05 -->\n" +
        "- [observed] Crash rate fell. <!-- by:claude-code at:2026-12-05 -->\n\n## History\n",
    );
    expect(f?.content).toContain("updated: 2026-12-05");
    expect(f?.content).toContain("sources: [claude-personal, claude-code]");
    expect(f?.content).toContain("custom_key: keep me");
    expect(out.data).toMatchObject({ created: false, skipped: [], version: f?.version });
    expect(store.commits.at(-1)?.info).toEqual({ tool: "memory_append", actor });
  });

  it("checks privacy on the new lines with the file path", async () => {
    await call("memory_append", { path: "people/alex-example.md", lines: ["[stated] Likes chess."] });
    // Once for the new lines, and once for the existing file's decoded frontmatter, which append rewrites.
    expect(privacy).toHaveBeenCalledTimes(2);
    expect(privacy).toHaveBeenNthCalledWith(1, "- [stated] Likes chess. <!-- by:claude-code at:2026-12-05 -->", { path: "people/alex-example.md" });
  });

  it("creates a missing file with frontmatter", async () => {
    const out = await call("memory_append", { path: "projects/snoozly/topics/pricing.md", lines: ["[inferred] Annual plan wins."], description: "Read for pricing work." });
    expect(out.data?.created).toBe(true);
    const f = await store.get("projects/snoozly/topics/pricing.md");
    expect(f?.content).toBe(
      "---\nname: pricing\ndescription: Read for pricing work.\naliases: []\nsources: [claude-code]\nupdated: 2026-12-05\n---\n- [inferred] Annual plan wins. <!-- by:claude-code at:2026-12-05 -->\n",
    );
  });

  it("uses a default description when none is given", async () => {
    await call("memory_append", { path: "topics/new.md", lines: ["[stated] x"] });
    expect((await store.get("topics/new.md"))?.content).toContain('description: "TODO: describe when to read this file"');
  });

  it("skips duplicate facts and reports them", async () => {
    const before = await versionOf("areas/snoozly.md");
    const out = await call("memory_append", { path: "areas/snoozly.md", lines: ["[observed] built with expo and  supabase."] });
    expect(out.data).toMatchObject({ appended: [], version: before });
    expect((out.data?.skipped as string[]).length).toBe(1);
    expect(out.text).toContain("Nothing appended");
    const mixed = await call("memory_append", { path: "areas/snoozly.md", lines: ["[stated] New one.", "[stated] New one.", "[stated] Previously named Dozer."] });
    expect((mixed.data?.appended as string[]).length).toBe(1);
    expect((mixed.data?.skipped as string[]).length).toBe(2);
  });

  it("rejects untagged lines and line breaks with the index", async () => {
    const err = await expectCode(call("memory_append", { path: "topics/a.md", lines: ["[stated] ok", "not tagged"] }), "INVALID_FORMAT");
    expect(err.message).toContain("lines[1]");
    await expectCode(call("memory_append", { path: "topics/a.md", lines: ["[stated] a\nb"] }), "INVALID_FORMAT");
    await expectCode(call("memory_append", { path: "topics/a.md", lines: [] }), "INVALID_FORMAT");
  });

  it("gives TOO_LARGE when the file would exceed the limit", async () => {
    const lines = Array.from({ length: 40 }, (_, i) => `[stated] ${i} ${"y".repeat(1900)}`);
    await expectCode(call("memory_append", { path: "topics/a.md", lines }), "TOO_LARGE");
  });

  it("refuses private data", async () => {
    privacy.mockImplementation(() => {
      throw new MemoryError("PRIVACY_REFUSED", "Refused.");
    });
    await expectCode(call("memory_append", { path: "topics/a.md", lines: ["[stated] x"] }), "PRIVACY_REFUSED");
    expect(store.commits).toHaveLength(0);
  });

  it("retries on a concurrent write and keeps both changes", async () => {
    let interfered = 0;
    const racing: MemoryStore = {
      snapshot: (o) => store.snapshot(o),
      get: async (p) => {
        const f = await store.get(p);
        if (interfered < 2 && f) {
          interfered++;
          // Another client appends between our read and our write.
          await store.put(p, `${f.content}- [stated] Concurrent ${interfered}.\n`, f.version, { tool: "memory_append", actor: { client: "grok", user: "octocat" } });
        }
        return f;
      },
      put: (p, c, v, i) => store.put(p, c, v, i),
      delete: (p, v, i) => store.delete(p, v, i),
    };
    const out = await call("memory_append", { path: "areas/snoozly.md", lines: ["[stated] Mine."] }, { ...ctx, store: racing });
    const f = await store.get("areas/snoozly.md");
    expect(f?.content).toContain("Concurrent 1.");
    expect(f?.content).toContain("Concurrent 2.");
    expect(f?.content).toContain("- [stated] Mine.");
    expect(out.data?.version).toBe(f?.version);
  });

  it("gives up after repeated conflicts", async () => {
    let puts = 0;
    const always: MemoryStore = {
      snapshot: (o) => store.snapshot(o),
      get: (p) => store.get(p),
      delete: (p, v, i) => store.delete(p, v, i),
      put: async () => {
        puts++;
        throw new MemoryError("VERSION_CONFLICT", "changed", { details: { current: "x" } });
      },
    };
    await expectCode(call("memory_append", { path: "areas/snoozly.md", lines: ["[stated] Mine."] }, { ...ctx, store: always }), "VERSION_CONFLICT");
    expect(puts).toBe(4);
  });
});

describe("memory_str_replace", () => {
  it("replaces a unique occurrence and re-stamps the file", async () => {
    const v = await versionOf("areas/snoozly.md");
    const out = await call("memory_str_replace", { path: "areas/snoozly.md", old: "Free tier first.", new: "Paid tier first.", version: v });
    const f = await store.get("areas/snoozly.md");
    expect(f?.content).toContain("- [inferred] Paid tier first. <!-- by:claude-work at:2026-08-01 -->");
    expect(f?.content).toContain("updated: 2026-12-05");
    expect(out.data?.version).toBe(f?.version);
    // The whole line the edit touches is scanned, so a value cannot be completed across the boundary.
    expect(privacy).toHaveBeenCalledWith("- [inferred] Paid tier first. <!-- by:claude-work at:2026-08-01 -->", { path: "areas/snoozly.md" });
    expect(store.commits.at(-1)?.info.tool).toBe("memory_str_replace");
  });

  it("errors: NOT_UNIQUE, NOT_FOUND, VERSION_CONFLICT, INVALID_FORMAT, PRIVACY_REFUSED", async () => {
    const v = await versionOf("areas/snoozly.md");
    const nu = await expectCode(call("memory_str_replace", { path: "areas/snoozly.md", old: "[stated]", new: "[inferred]", version: v }), "NOT_UNIQUE");
    expect(nu.details?.count).toBe(2);
    await expectCode(call("memory_str_replace", { path: "areas/snoozly.md", old: "nowhere", new: "x", version: v }), "NOT_FOUND");
    await expectCode(call("memory_str_replace", { path: "topics/none.md", old: "a", new: "b", version: v }), "NOT_FOUND");
    const vc = await expectCode(call("memory_str_replace", { path: "areas/snoozly.md", old: "Free", new: "Paid", version: "old" }), "VERSION_CONFLICT");
    expect(vc.details?.current).toBe(v);
    await expectCode(call("memory_str_replace", { path: "areas/snoozly.md", old: "- [inferred] Free", new: "- Free", version: v }), "INVALID_FORMAT");
    privacy.mockImplementation(() => {
      throw new MemoryError("PRIVACY_REFUSED", "Refused.");
    });
    await expectCode(call("memory_str_replace", { path: "areas/snoozly.md", old: "Free", new: "secret", version: v }), "PRIVACY_REFUSED");
    expect(await versionOf("areas/snoozly.md")).toBe(v);
  });
});

describe("memory_delete", () => {
  it("deletes with the right version", async () => {
    const v = await versionOf("people/alex-example.md");
    const out = await call("memory_delete", { path: "people/alex-example.md", version: v });
    expect(out.data).toEqual({ path: "people/alex-example.md", deleted: true });
    expect(await store.get("people/alex-example.md")).toBeNull();
    expect(store.commits.at(-1)).toEqual({ op: "delete", path: "people/alex-example.md", info: { tool: "memory_delete", actor } });
  });

  it("errors on missing files, wrong versions and eval paths", async () => {
    await expectCode(call("memory_delete", { path: "topics/none.md", version: "x" }), "NOT_FOUND");
    const err = await expectCode(call("memory_delete", { path: "people/alex-example.md", version: "x" }), "VERSION_CONFLICT");
    expect(err.details?.current).toBe(await versionOf("people/alex-example.md"));
    await expectCode(call("memory_delete", { path: "evals/handbacks/2026-11.jsonl", version: "x" }), "INVALID_PATH");
  });
});

describe("log_handback and log_outcome", () => {
  const handback = {
    agent: "claude-code",
    model: "claude-sonnet-5-5",
    repo: "example/snoozly",
    task: "Fix the alarm snooze bug.",
    claims: ["Snooze now repeats", "All tests pass"],
    tests_run: [{ command: "npm test", result: "pass", summary: "42 passed" }],
    files_changed: ["src/alarm.ts"],
  };

  it("appends a validated record to the monthly file and returns the id", async () => {
    const out = await call("log_handback", handback);
    const id = out.data?.id as string;
    expect(id).toMatch(/^hb_2026-12-05_[0-9a-f]{6}$/);
    expect(out.text).toContain(id);
    expect(out.data?.path).toBe("evals/handbacks/2026-12.jsonl");
    const f = await store.get("evals/handbacks/2026-12.jsonl");
    const record = JSON.parse(f?.content.trim() ?? "");
    expect(record).toEqual({ schema: "markscheme.handback/v1", id, ts: "2026-12-05T10:00:00.000Z", client: "claude-code", ...handback });
    expect(Object.keys(record).slice(0, 3)).toEqual(["schema", "id", "ts"]);
    expect(privacy).toHaveBeenCalledWith(JSON.stringify(record), { path: "evals/handbacks/2026-12.jsonl" });
    expect(store.commits.at(-1)?.info.tool).toBe("log_handback");

    await call("log_handback", { ...handback, tests_run: [] });
    const lines = (await store.get("evals/handbacks/2026-12.jsonl"))?.content.split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
  });

  it("names files by month and keeps months apart", async () => {
    await call("log_handback", handback, { ...ctx, now: () => new Date("2027-01-01T00:00:01Z") });
    expect(await store.get("evals/handbacks/2027-01.jsonl")).not.toBeNull();
    expect((await store.get("evals/handbacks/2026-11.jsonl"))?.content).toBe("{}\n");
  });

  it("rejects invalid handbacks", async () => {
    await expectCode(call("log_handback", { ...handback, tests_run: [{ command: "npm test", result: "ok" }] }), "INVALID_FORMAT");
    await expectCode(call("log_handback", { ...handback, extra: 1 }), "INVALID_FORMAT");
    await expectCode(call("log_handback", { ...handback, client: "spoofed" }), "INVALID_FORMAT");
    const noTask: Record<string, unknown> = { ...handback };
    delete noTask.task;
    await expectCode(call("log_handback", noTask), "INVALID_FORMAT");
    expect(await store.get("evals/handbacks/2026-12.jsonl")).toBeNull();
  });

  it("refuses secrets in handbacks", async () => {
    privacy.mockImplementation(() => {
      throw new MemoryError("PRIVACY_REFUSED", "Refused.");
    });
    await expectCode(call("log_handback", handback), "PRIVACY_REFUSED");
  });

  it("logs outcomes", async () => {
    const out = await call("log_outcome", { handback_id: "hb_2026-12-01_abc123", kind: "bug", severity: "high", note: "Snooze broke on Sundays." });
    expect(out.data?.path).toBe("evals/outcomes/2026-12.jsonl");
    expect(out.data?.id).toBe("hb_2026-12-01_abc123");
    const record = JSON.parse((await store.get("evals/outcomes/2026-12.jsonl"))?.content ?? "");
    expect(record).toEqual({
      schema: "markscheme.outcome/v1",
      handback_id: "hb_2026-12-01_abc123",
      ts: "2026-12-05T10:00:00.000Z",
      kind: "bug",
      severity: "high",
      note: "Snooze broke on Sundays.",
    });
    await expectCode(call("log_outcome", { handback_id: "nope", kind: "bug" }), "INVALID_FORMAT");
    await expectCode(call("log_outcome", { handback_id: "hb_2026-12-01_abc123", kind: "great" }), "INVALID_FORMAT");
  });

  it("retries log appends on conflict", async () => {
    let first = true;
    const racing: MemoryStore = {
      snapshot: (o) => store.snapshot(o),
      get: async (p) => {
        const f = await store.get(p);
        if (first) {
          first = false;
          await store.put(p, '{"other":1}\n', null, { tool: "log_outcome", actor });
        }
        return f;
      },
      put: (p, c, v, i) => store.put(p, c, v, i),
      delete: (p, v, i) => store.delete(p, v, i),
    };
    await call("log_outcome", { handback_id: "hb_2026-12-01_abc123", kind: "accepted" }, { ...ctx, store: racing });
    const lines = (await store.get("evals/outcomes/2026-12.jsonl"))?.content.split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines?.[0]).toBe('{"other":1}');
  });
});

describe("security review", () => {
  it("labels memory as data in structured results too", async () => {
    const list = await call("memory_list", {});
    const read = await call("memory_read", { path: "areas/snoozly.md" });
    const search = await call("memory_search", { query: "Expo" });
    for (const out of [list, read, search]) expect(out.data?.notice).toBe(DATA_NOTICE);
  });

  it("checks the size of a str_replace result before scanning it for private data", async () => {
    const version = await versionOf("areas/snoozly.md");
    const huge = `- [stated] ${"z".repeat(LIMITS.maxFileBytes)}`;
    await expectCode(call("memory_str_replace", { path: "areas/snoozly.md", old: "Free tier first.", new: huge, version }), "TOO_LARGE");
    expect(privacy).not.toHaveBeenCalled();
  });

  it("caps free-text inputs well above the file limit", async () => {
    const big = "x".repeat(LIMITS.maxFileBytes * 4 + 1);
    await expectCode(call("memory_write", { path: "topics/a.md", content: big }), "INVALID_FORMAT");
    const version = await versionOf("areas/snoozly.md");
    await expectCode(call("memory_str_replace", { path: "areas/snoozly.md", old: big, new: "x", version }), "INVALID_FORMAT");
    await expectCode(call("memory_str_replace", { path: "areas/snoozly.md", old: "Free", new: big, version }), "INVALID_FORMAT");
    expect(privacy).not.toHaveBeenCalled();
  });

  it("keeps one record per physical line, even for Unicode line separators", async () => {
    const claims = ["line\none", "cr\rtwo", "ls\u2028three", "ps\u2029four", "nel\u0085five"];
    await call("log_handback", {
      agent: "claude-code",
      model: "m",
      task: "t",
      claims,
      tests_run: [],
    });
    const content = (await store.get("evals/handbacks/2026-12.jsonl"))?.content ?? "";
    // Python's str.splitlines() also breaks on these; a JSONL reader must see exactly one record.
    // eslint-disable-next-line no-control-regex
    expect(content.split(/\r\n|[\n\r\u000b\u000c\u001c-\u001e\u0085\u2028\u2029]/).filter(Boolean)).toHaveLength(1);
    expect(JSON.parse(content).claims).toEqual(claims);
  });

  it("refuses to grow a monthly eval log without bound", async () => {
    const big = `${JSON.stringify({ filler: "f".repeat(1000) })}\n`.repeat(1000);
    await store.seed({ "evals/outcomes/2026-12.jsonl": big });
    await expectCode(call("log_outcome", { handback_id: "hb_2026-12-01_abc123", kind: "accepted" }), "TOO_LARGE");
    expect((await store.get("evals/outcomes/2026-12.jsonl"))?.content).toBe(big);
  });
});
