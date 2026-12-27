// outputSchema on every tool (DESIGN 7.9). Runs every tool in TOOLS through the real server and
// validates each successful structuredContent against the tool's schema, so schema drift between
// src/core/tools.ts and src/mcp/output-schemas.ts fails here. Written over TOOLS: a new tool fails
// until it has both an explicit schema and a sample call below.
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { TOOLS } from "../src/core/tools.ts";
import { DATA_NOTICE, type ToolContext, type ToolDef } from "../src/core/types.ts";
import { GENERIC_OUTPUT_SCHEMA, OUTPUT_SCHEMAS, outputSchemaFor } from "../src/mcp/output-schemas.ts";
import { runTool } from "../src/mcp/register.ts";
import type { InMemoryStore } from "../src/store/memory.ts";
import { InMemoryRunStore } from "../src/store/runs-memory.ts";
import { fakePng, fileArgs, putBytes, testFileDeps } from "./files-fakes.ts";
import { LEGACY, MODERN, resultOf, rpc, seededContext } from "./mcp-rpc.ts";

interface RunState {
  store: InMemoryStore;
  files: ReturnType<typeof testFileDeps>;
  /** The tool context's clock, so signed URLs are checked at the same time they were made. */
  now: () => number;
  /** Last structuredContent per tool name. */
  last: Map<string, Record<string, unknown>>;
}

type SampleInput = (s: RunState) => Promise<Record<string, unknown>> | Record<string, unknown>;

async function versionOf(s: RunState, path: string): Promise<string> {
  const file = await s.store.get(path);
  if (!file) throw new Error(`test setup: ${path} is missing`);
  return file.version;
}

const runId = (s: RunState): string => (s.last.get("run_start")?.run as { id: string }).id;

/**
 * Sample calls per tool, run in TOOLS order against one store, so later tools can use what earlier
 * ones wrote. Each list covers the tool's different result shapes (hits and no hits, pagination
 * past the end, a dated as_of, an append that is refused in favour of memory_supersede).
 */
const SAMPLE_CALLS: Record<string, SampleInput[]> = {
  memory_brief: [() => ({ task: "Plan the Snoozly launch" }), () => ({ task: "Plan the Snoozly launch", data: true }), () => ({ task: "zebra", max_tokens: 300, also: ["zebra crossing"], repo: "snoozly/app", project: "nothing" })],
  memory_list: [() => ({}), () => ({ prefix: "areas/" }), () => ({ stale_only: true })],
  memory_read: [
    () => ({ path: "areas/snoozly.md" }),
    () => ({ path: "areas/snoozly.md", offset: 99 }),
    () => ({ path: "areas/snoozly.md", as_of: "2026-01-01" }),
  ],
  memory_search: [
    () => ({ query: "Snoozly launch" }),
    () => ({ query: "zebra crossing" }),
    () => ({ query: "launch", mode: "lexical", include_history: true, as_of: "2026-11-10" }),
  ],
  memory_write: [
    () => ({ path: "topics/pricing.md", content: "---\nname: Pricing\ndescription: Snoozly pricing\n---\n- [stated] Snoozly costs 4 pounds a month.\n" }),
  ],
  memory_append: [
    () => ({ path: "areas/snoozly.md", lines: ["[stated] Snoozly has 40 beta testers."] }),
    () => ({ path: "areas/snoozly.md", lines: ["[stated] Snoozly launches on 1 May 2027. <!-- key:snoozly.launch-date -->"] }),
    () => ({ path: "people/sam-example.md", lines: ["[stated] Sam Example designs the Snoozly app."], description: "Sam Example, designer" }),
  ],
  memory_str_replace: [async (s) => ({ path: "topics/pricing.md", old: "4 pounds", new: "5 pounds", version: await versionOf(s, "topics/pricing.md") })],
  memory_supersede: [() => ({ path: "areas/snoozly.md", key: "snoozly.launch-date", new_line: "[stated] Snoozly launches on 14 April 2027." })],
  memory_save_session: [
    () => ({ summary: "Launch planning", facts: [{ text: "Snoozly has 55 beta testers.", tag: "stated" }], dry_run: true }),
    () => ({
      summary: "Launch planning",
      facts: [
        { text: "Snoozly launches on 14 April 2027.", tag: "stated" },
        { text: "The user asked for a summary.", tag: "stated" },
        { text: "Priya Example leads support at Globex.", tag: "stated", path: "people/priya-example.md" },
      ],
    }),
  ],
  memory_undo: [
    async (s) => ({ save_id: (await s.store.snapshot({ includeEvals: true })).files.filter((f) => f.path.startsWith("evals/saves/")).map((f) => f.path.split("/").pop()!.replace(".json", "")).at(-1) }),
  ],
  memory_delete: [async (s) => ({ path: "topics/pricing.md", version: await versionOf(s, "topics/pricing.md") })],
  log_handback: [
    () => ({
      agent: "claude-code",
      model: "claude-test",
      task: "Tidy the Snoozly pricing copy",
      claims: ["pricing copy updated"],
      tests_run: [{ command: "npm test", result: "pass" }],
    }),
  ],
  log_outcome: [(s) => ({ handback_id: String(s.last.get("log_handback")?.id), kind: "accepted" })],
  run_start: [
    () => ({ title: "Snoozly pricing page", repo: "snoozly/web", needs: { question: "Ship it?", options: ["yes", "no"], url: "https://example.com/q" } }),
  ],
  run_update: [
    (s) => ({ id: runId(s), status: "running" }),
    (s) => ({ id: runId(s), event: { kind: "check", data: { claim: "tests pass", verdict: "verified" } } }),
  ],
  run_finish: [(s) => ({ id: runId(s), status: "done", result: "Shipped" })],
  run_list: [() => ({}), () => ({ status: ["queued"] }), (s) => ({ id: runId(s) })],
  memory_save_document: [
    () => ({ title: "Snoozly launch brief", description: "Launch brief", source_url: "https://example.com/brief", source_type: "gdoc", text: "# Brief\n\nSnoozly launches in spring." }),
    () => ({ title: "Long transcript", description: "Call transcript", source_url: "urn:call:test", source_type: "transcript", text: "Speaker: a line of the call.\n".repeat(4000) }),
    () => ({ title: "Snoozly launch brief", description: "Launch brief", source_url: "https://example.com/brief", source_type: "gdoc", text: "# Brief\n\nSnoozly launches in spring." }),
  ],
  memory_read_document: [() => ({ slug: "snoozly-launch-brief" }), () => ({ slug: "long-transcript", part: 2 }), () => ({ slug: "long-transcript", max_chars: 100 })],
  memory_delete_document: [async (s) => ({ slug: "snoozly-launch-brief", version: await versionOf(s, "docs/snoozly-launch-brief/index.md") })],
  memory_request_upload: [async () => fileArgs("scan.png", fakePng(), "image/png")],
  memory_complete_upload: [
    async (s) => {
      const req = s.last.get("memory_request_upload")!;
      const res = await putBytes(s.files, String(req.upload_url), fakePng(), "image/png", { now: s.now });
      if (res.status !== 201) throw new Error(`test setup: upload answered ${res.status}`);
      return { upload_id: String(req.upload_id), description: "A test scan" };
    },
    (s) => ({ upload_id: String(s.last.get("memory_request_upload")!.upload_id), description: "A test scan" }),
  ],
  memory_get_file: [() => ({ path: "files/scan.md" })],
  // Reports only: removing anything needs a stored file, and the sample above has just been deleted.
  memory_clean_up_files: [() => ({})],
  memory_delete_file: [async (s) => ({ path: "files/scan.md", version: await versionOf(s, "files/scan.md") })],
};

describe("output schema coverage", () => {
  it("every tool in TOOLS has an explicit output schema", () => {
    const missing = TOOLS.map((t) => t.name).filter((name) => !Object.hasOwn(OUTPUT_SCHEMAS, name));
    expect(missing, `tools without an entry in OUTPUT_SCHEMAS: ${missing.join(", ")}`).toEqual([]);
  });

  it("has no schema for a tool that does not exist (catches renames and typos)", () => {
    const names = new Set(TOOLS.map((t) => t.name));
    expect(Object.keys(OUTPUT_SCHEMAS).filter((name) => !names.has(name))).toEqual([]);
  });

  it("every tool in TOOLS has sample calls in this test", () => {
    const missing = TOOLS.map((t) => t.name).filter((name) => !SAMPLE_CALLS[name]?.length);
    expect(missing, `add sample calls for: ${missing.join(", ")}`).toEqual([]);
  });

  it("falls back to a generic object schema for an unknown tool name", () => {
    expect(outputSchemaFor("not_a_tool")).toBe(GENERIC_OUTPUT_SCHEMA);
    expect(outputSchemaFor("toString")).toBe(GENERIC_OUTPUT_SCHEMA);
    expect(outputSchemaFor("memory_read")).toBe(OUTPUT_SCHEMAS.memory_read);
  });
});

describe("loose schemas", () => {
  const schema = OUTPUT_SCHEMAS.memory_write!;

  it("accept fields a later version adds", () => {
    expect(schema.safeParse({ path: "profile.md", version: "abc", created: true, added_in_v3: [1, 2] }).success).toBe(true);
  });

  it("reject a result missing a stable field or with a wrong type", () => {
    expect(schema.safeParse({ path: "profile.md", created: true }).success).toBe(false);
    expect(schema.safeParse({ path: "profile.md", version: 7, created: true }).success).toBe(false);
  });
});

describe.each([LEGACY, MODERN])("every tool through the real server (%s)", (version) => {
  it("advertises each tool's outputSchema in tools/list", async () => {
    const { ctx } = await seededContext();
    const tools = resultOf(await rpc(() => ctx, "tools/list", {}, { version })).tools as Array<{ name: string; outputSchema?: Record<string, unknown> }>;
    for (const tool of tools) {
      expect(tool.outputSchema, tool.name).toMatchObject({ type: "object" });
      expect(tool.outputSchema).toEqual(z.toJSONSchema(outputSchemaFor(tool.name), { io: "output" }));
    }
  });

  it("returns structuredContent that matches the tool's schema for every sample call", async () => {
    const { store, ctx: base } = await seededContext();
    const files = testFileDeps();
    const ctx: ToolContext = { ...base, files, actor: { ...base.actor, userId: 1001 }, runs: new InMemoryRunStore() };
    const state: RunState = { store, files, now: () => base.now().getTime(), last: new Map() };
    const calls: string[] = [];
    for (const def of TOOLS) {
      for (const sample of SAMPLE_CALLS[def.name] ?? []) {
        const args = await sample(state);
        const result = resultOf(await rpc(() => ctx, "tools/call", { name: def.name, arguments: args }, { version }));
        const label = `${def.name} ${JSON.stringify(args)}`;
        // The SDK reports an output validation failure as an isError result; show its text if so.
        expect(result.isError, `${label}: ${JSON.stringify(result.content)}`).toBeUndefined();
        const parsed = outputSchemaFor(def.name).safeParse(result.structuredContent);
        expect(parsed.success, `${label}: ${parsed.success ? "" : parsed.error.message}`).toBe(true);
        state.last.set(def.name, result.structuredContent as Record<string, unknown>);
        calls.push(def.name);
      }
    }
    expect(new Set(calls)).toEqual(new Set(TOOLS.map((t) => t.name)));
    // The samples reach the shapes they claim to: a new file from append and a real supersede.
    expect(state.last.get("memory_append")).toMatchObject({ created: true });
    expect(state.last.get("memory_supersede")).toMatchObject({ superseded: { until: "2026-12-09" } });
    // Results that quote stored text (needs_supersede[].current_text, superseded.text) are labelled as data.
    for (const name of ["memory_append", "memory_supersede"]) expect(state.last.get(name)?.notice, name).toBe(DATA_NOTICE);
  });

  it("returns errors as isError without structuredContent, and the SDK lets them through", async () => {
    const { ctx } = await seededContext();
    const result = resultOf(await rpc(() => ctx, "tools/call", { name: "memory_read", arguments: { path: "areas/missing.md" } }, { version }));
    expect(result.isError).toBe(true);
    expect(result).not.toHaveProperty("structuredContent");
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("memory_append needs_supersede", () => {
  it("names the line to supersede in the structured result, and the schema checks its items", async () => {
    const { ctx } = await seededContext();
    const result = resultOf(
      await rpc(() => ctx, "tools/call", {
        name: "memory_append",
        arguments: { path: "areas/snoozly.md", lines: ["[stated] Snoozly launches on 1 May 2027. <!-- key:snoozly.launch-date -->"] },
      }),
    );
    const data = result.structuredContent as { appended: string[]; needs_supersede: Array<Record<string, unknown>> };
    expect(data.appended).toEqual([]);
    expect(data.needs_supersede).toEqual([expect.objectContaining({ key: "snoozly.launch-date", current_line_id: expect.stringMatching(/^L[0-9a-f]{8}/) })]);
    const broken = { ...data, needs_supersede: [{ index: 0 }] };
    expect(OUTPUT_SCHEMAS.memory_append!.safeParse(broken).success).toBe(false);
    const unlabelled: Record<string, unknown> = { ...data };
    delete unlabelled.notice;
    expect(OUTPUT_SCHEMAS.memory_append!.safeParse(unlabelled).success).toBe(false);
  });
});

describe("runTool structured fallback", () => {
  const textOnly: ToolDef = {
    name: "text_only",
    title: "Text only",
    description: "Returns text and no data.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    handler: async () => ({ text: "plain answer" }),
  };

  it("gives a text-only tool its text as structuredContent, which the generic schema accepts", async () => {
    const r = await runTool(textOnly, {} as ToolContext, {});
    expect(r.structuredContent).toEqual({ text: "plain answer" });
    expect(GENERIC_OUTPUT_SCHEMA.safeParse(r.structuredContent).success).toBe(true);
  });

  it("does not attach structuredContent to an error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runTool({ ...textOnly, handler: async () => Promise.reject(new Error("boom")) }, {} as ToolContext, {});
    vi.restoreAllMocks();
    expect(r.isError).toBe(true);
    expect(r).not.toHaveProperty("structuredContent");
  });
});
