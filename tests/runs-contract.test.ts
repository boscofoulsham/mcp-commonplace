// Contract A (docs/v3-contracts.md): live run state. Every behaviour runs against both stores, the
// in-memory one and D1's SQL on node:sqlite, so they cannot drift. Fictional data only (Snoozly Ltd).
import { oneLine } from "../src/core/brief/lines.ts";
import { describe, expect, it } from "vitest";
import { RUN_TOOLS } from "../src/core/run-tools.ts";
import { LIMITS_RUNS, type Run, type RunEvent } from "../src/core/runs/types.ts";
import { TOOLS } from "../src/core/tools.ts";
import { DATA_NOTICE, type ToolContext } from "../src/core/types.ts";
import { call, clock, context, SqliteD1, STORES } from "./runs-helpers.ts";
import { D1RunStore } from "../src/store/runs-d1.ts";

const RUN_FIELDS = ["id", "title", "repo", "chat_url", "agent", "parent_id", "status", "started_at", "updated_at", "needs", "result"];
const EVENT_FIELDS = ["run_id", "at", "kind", "text", "data"];
const NEEDS = { question: "Ship on Friday?", options: ["yes", "no"], url: "https://example.com/q/1" };
// Built at run time so no secret-shaped literal sits in the file.
const fakeToken = () => ["ghp", "_", "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z0123"].join("");

async function start(ctx: ToolContext, input: Record<string, unknown> = {}): Promise<Run> {
  return (await call(ctx, "run_start", { title: "Snoozly launch page", ...input })).data!.run as Run;
}
async function update(ctx: ToolContext, input: Record<string, unknown>): Promise<{ run: Run; event: RunEvent | null }> {
  return (await call(ctx, "run_update", input)).data as { run: Run; event: RunEvent | null };
}
async function finish(ctx: ToolContext, input: Record<string, unknown>): Promise<{ run: Run; event: RunEvent | null }> {
  return (await call(ctx, "run_finish", input)).data as { run: Run; event: RunEvent | null };
}
async function list(ctx: ToolContext, input: Record<string, unknown> = {}): Promise<Run[]> {
  return (await call(ctx, "run_list", input)).data!.runs as Run[];
}
async function withEvents(ctx: ToolContext, id: string): Promise<{ run: Run; events: RunEvent[] }> {
  return (await call(ctx, "run_list", { id })).data as { run: Run; events: RunEvent[] };
}

describe("run tool definitions", () => {
  it("are listed after the memory tools, so the existing order does not change", () => {
    expect(RUN_TOOLS.map((t) => t.name)).toEqual(["run_start", "run_update", "run_finish", "run_list"]);
    const first = TOOLS.findIndex((t) => t.name === "run_start");
    expect(TOOLS.slice(first, first + 4)).toEqual(RUN_TOOLS);
    expect(TOOLS[0]!.name).toBe("memory_list");
    expect(TOOLS[first - 1]!.name).toBe("log_outcome");
  });
});

describe("without a run store", () => {
  it.each([
    ["run_start", { title: "x" }],
    ["run_update", { id: "run_x" }],
    ["run_finish", { id: "run_x", status: "done", result: "ok" }],
    ["run_list", {}],
  ])("%s says NOT_CONFIGURED", async (name, input) => {
    await expect(call(context(undefined), name, input)).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
  });

  it("refuses a context with no signed-in GitHub user id", async () => {
    const ctx = context(STORES[0]!.make(), clock(), null);
    await expect(call(ctx, "run_list", {})).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe.each(STORES)("$name", ({ make }) => {
  it("starts a run with every field present", async () => {
    const ctx = context(make());
    const out = await call(ctx, "run_start", { title: "Snoozly launch page" });
    const run = out.data!.run as Run;
    expect(Object.keys(run)).toEqual(expect.arrayContaining(RUN_FIELDS));
    expect(run).toMatchObject({
      title: "Snoozly launch page",
      status: "running",
      repo: null,
      chat_url: null,
      agent: null,
      parent_id: null,
      needs: null,
      result: null,
      started_at: "2026-12-09T10:00:00.000Z",
      updated_at: "2026-12-09T10:00:00.000Z",
    });
    expect(run.id).toMatch(/^run_[A-Za-z0-9_-]{22}$/);
    expect(out.text).toContain(DATA_NOTICE);
    expect(out.text).toContain(run.id);
  });

  it("gives unguessable, distinct ids", async () => {
    const ctx = context(make());
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) ids.add((await start(ctx)).id);
    expect(ids.size).toBe(50);
  });

  it("stores the optional fields and makes needs mean needs_you", async () => {
    const ctx = context(make());
    const run = await start(ctx, { repo: "snoozly/web", chat_url: "https://claude.ai/chat/abc", agent: "claude-code", needs: NEEDS });
    expect(run).toMatchObject({ repo: "snoozly/web", chat_url: "https://claude.ai/chat/abc", agent: "claude-code", status: "needs_you", needs: NEEDS });
    const queued = await start(ctx, { needs: { question: "Which colour?" }, status: "needs_you" });
    expect(queued.needs).toEqual({ question: "Which colour?", options: [], url: null });
    // A given status wins, and needs only goes with needs_you.
    expect(await start(ctx, { needs: NEEDS, status: "queued" })).toMatchObject({ status: "queued", needs: null });
  });

  it("links a child to a parent that exists for this user, and only then", async () => {
    const store = make();
    const ctx = context(store);
    const parent = await start(ctx);
    expect((await start(ctx, { parent_id: parent.id })).parent_id).toBe(parent.id);
    await expect(start(ctx, { parent_id: "run_AAAAAAAAAAAAAAAAAAAAAA" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(start(context(store, clock(), 2002), { parent_id: parent.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("updates fields and appends events", async () => {
    const time = clock();
    const ctx = context(make(), time);
    const run = await start(ctx, { repo: "snoozly/web" });
    time.set("2026-12-09T10:05:00.000Z");
    const none = await update(ctx, { id: run.id, title: "Snoozly launch page v2", repo: null, status: "checking" });
    expect(none.event).toBeNull();
    expect(none.run).toMatchObject({ title: "Snoozly launch page v2", repo: null, status: "checking", updated_at: "2026-12-09T10:05:00.000Z" });
    const { event } = await update(ctx, { id: run.id, event: { kind: "progress", text: "Hero section built" } });
    expect(Object.keys(event!)).toEqual(expect.arrayContaining(EVENT_FIELDS));
    expect(event).toMatchObject({ run_id: run.id, at: "2026-12-09T10:05:00.000Z", kind: "progress", text: "Hero section built", data: null });
  });

  it("normalises check data and keeps extra keys", async () => {
    const ctx = context(make());
    const run = await start(ctx);
    const { event } = await update(ctx, { id: run.id, event: { kind: "check", data: { claim: "tests pass", verdict: "verified", seconds: 4 } } });
    expect(event!.data).toEqual({ claim: "tests pass", verdict: "verified", evidence: null, checker: null, seconds: 4 });
    await expect(update(ctx, { id: run.id, event: { kind: "check", data: { claim: "x", verdict: "probably" } } })).rejects.toMatchObject({ code: "INVALID_FORMAT" });
    await expect(update(ctx, { id: run.id, event: { kind: "check" } })).rejects.toMatchObject({ code: "INVALID_FORMAT" });
  });

  it("applies the needs and status rules", async () => {
    const ctx = context(make());
    const { id } = await start(ctx);
    expect((await update(ctx, { id, needs: NEEDS })).run).toMatchObject({ status: "needs_you", needs: NEEDS });
    // An event or a title change keeps the question.
    expect((await update(ctx, { id, title: "t", event: { kind: "progress", text: "waiting" } })).run.needs).toEqual(NEEDS);
    expect((await update(ctx, { id, status: "needs_you" })).run.needs).toEqual(NEEDS);
    expect((await update(ctx, { id, status: "running" })).run).toMatchObject({ status: "running", needs: null });
    expect((await update(ctx, { id, needs: NEEDS })).run.status).toBe("needs_you");
    expect((await update(ctx, { id, needs: null })).run).toMatchObject({ status: "needs_you", needs: null });
  });

  it("finishes idempotently for the same status and result", async () => {
    const time = clock();
    const ctx = context(make(), time);
    const { id } = await start(ctx, { needs: NEEDS });
    const input = { id, status: "done", result: "Shipped", event: { kind: "handback", text: "All done" } };
    const first = await finish(ctx, input);
    expect(first.run).toMatchObject({ status: "done", result: "Shipped", needs: null });
    expect(first.event).toMatchObject({ kind: "handback" });
    time.set("2026-12-09T11:00:00.000Z");
    const again = await finish(ctx, input);
    expect(again.run).toEqual(first.run);
    expect(again.event).toEqual(first.event);
    expect((await withEvents(ctx, id)).events).toHaveLength(1);
    expect((await finish(ctx, { id, status: "done", result: "Shipped" })).event).toBeNull();
    // A finished run still accepts events, including through a repeated finish.
    const later = await finish(ctx, { ...input, event: { kind: "progress", text: "Docs tidied" } });
    expect(later.run.updated_at).toBe("2026-12-09T11:00:00.000Z");
    expect((await withEvents(ctx, id)).events.map((e) => e.text)).toEqual(["All done", "Docs tidied"]);
  });

  it("does not let a finished run change status, except by reopening it", async () => {
    const ctx = context(make());
    const { id } = await start(ctx);
    await finish(ctx, { id, status: "done", result: "Shipped" });
    const refused = [
      () => call(ctx, "run_finish", { id, status: "failed", result: "Shipped" }),
      () => call(ctx, "run_finish", { id, status: "done", result: "Something else" }),
      () => call(ctx, "run_update", { id, status: "checking" }),
      () => call(ctx, "run_update", { id, status: "failed" }),
      () => call(ctx, "run_update", { id, needs: NEEDS, event: { kind: "progress", text: "must not be stored" } }),
    ];
    for (const attempt of refused) await expect(attempt()).rejects.toMatchObject({ code: "INVALID_FORMAT" });
    const after = await withEvents(ctx, id);
    expect(after.run).toMatchObject({ status: "done", result: "Shipped" });
    expect(after.events).toEqual([]);
    // Same status, a title and an event are all fine.
    expect((await update(ctx, { id, status: "done", title: "Renamed", event: { kind: "progress", text: "note" } })).run.title).toBe("Renamed");
    expect((await update(ctx, { id, status: "running" })).run).toMatchObject({ status: "running", result: null });
    expect((await finish(ctx, { id, status: "failed", result: "Rolled back" })).run.status).toBe("failed");
  });

  it("lets run_finish add the result to a run marked done by run_update", async () => {
    const ctx = context(make());
    const { id } = await start(ctx);
    expect((await update(ctx, { id, status: "done" })).run.result).toBeNull();
    expect((await finish(ctx, { id, status: "done", result: "Shipped" })).run.result).toBe("Shipped");
  });

  it("says NOT_FOUND for an unknown run and for another user's run, and shows them nothing", async () => {
    const store = make();
    const mine = context(store);
    const other = context(store, clock(), 2002);
    const { id } = await start(mine);
    await update(mine, { id, event: { kind: "progress", text: "private to alex" } });
    for (const [ctx, target] of [[mine, "run_AAAAAAAAAAAAAAAAAAAAAA"], [other, id]] as const) {
      await expect(call(ctx, "run_update", { id: target, title: "x", event: { kind: "error", text: "x" } })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(call(ctx, "run_finish", { id: target, status: "done", result: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(call(ctx, "run_list", { id: target })).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    expect(await list(other)).toEqual([]);
    expect((await withEvents(mine, id)).events).toHaveLength(1);
    expect((await withEvents(mine, id)).run.title).toBe("Snoozly launch page");
  });

  it("lists newest updated first, with filters and a limit", async () => {
    const time = clock();
    const ctx = context(make(), time);
    const a = await start(ctx, { title: "a", repo: "snoozly/web" });
    time.set("2026-12-09T10:01:00.000Z");
    const b = await start(ctx, { title: "b", status: "queued" });
    time.set("2026-12-09T10:02:00.000Z");
    const c = await start(ctx, { title: "c", parent_id: a.id });
    await finish(ctx, { id: c.id, status: "done", result: "ok" });
    time.set("2026-12-09T10:03:00.000Z");
    await update(ctx, { id: a.id, event: { kind: "progress", text: "moved up" } });
    const titles = async (input: Record<string, unknown>) => (await list(ctx, input)).map((r) => r.title);
    expect(await titles({})).toEqual(["a", "c", "b"]);
    expect(await titles({ limit: 2 })).toEqual(["a", "c"]);
    expect(await titles({ status: "queued" })).toEqual(["b"]);
    expect(await titles({ status: ["queued", "done"] })).toEqual(["c", "b"]);
    expect(await titles({ open_only: true })).toEqual(["a", "b"]);
    expect(await titles({ open_only: true, status: "done" })).toEqual([]);
    expect(await titles({ repo: "snoozly/web" })).toEqual(["a"]);
    expect(await titles({ parent_id: a.id })).toEqual(["c"]);
    expect(b.status).toBe("queued");
  });

  it("breaks ties in updated_at newest-created first", async () => {
    const ctx = context(make());
    for (const title of ["1", "2", "3"]) await start(ctx, { title });
    expect((await list(ctx)).map((r) => r.title)).toEqual(["3", "2", "1"]);
  });

  it("keeps events with equal timestamps in the order they were written", async () => {
    const ctx = context(make());
    const { id } = await start(ctx);
    const texts = Array.from({ length: 25 }, (_, i) => `step ${i}`);
    for (const text of texts) await update(ctx, { id, event: { kind: "progress", text } });
    expect((await withEvents(ctx, id)).events.map((e) => e.text)).toEqual(texts);
  });

  it("never loses an event or a field when many agents write at once", async () => {
    const ctx = context(make());
    const { id } = await start(ctx);
    const writes = Array.from({ length: 40 }, (_, i) => update(ctx, { id, event: { kind: "progress", text: `agent ${i}` } }));
    writes.push(update(ctx, { id, title: "Renamed" }), update(ctx, { id, repo: "snoozly/web" }), update(ctx, { id, agent: "grok" }));
    await Promise.all(writes);
    const { run, events } = await withEvents(ctx, id);
    expect(events).toHaveLength(40);
    expect(new Set(events.map((e) => e.text)).size).toBe(40);
    expect(run).toMatchObject({ title: "Renamed", repo: "snoozly/web", agent: "grok" });
  });

  it("stores one event when the same finish is sent several times at once", async () => {
    const ctx = context(make());
    const { id } = await start(ctx);
    const input = { id, status: "done", result: "ok", event: { kind: "handback", text: "done" } };
    await Promise.all(Array.from({ length: 8 }, () => finish(ctx, input)));
    expect((await withEvents(ctx, id)).events).toHaveLength(1);
  });

  it("lets only one of two conflicting finishes win", async () => {
    const ctx = context(make());
    const { id } = await start(ctx);
    const results = await Promise.allSettled([
      finish(ctx, { id, status: "done", result: "a", event: { kind: "handback", text: "a" } }),
      finish(ctx, { id, status: "failed", result: "b", event: { kind: "error", text: "b" } }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const { run, events } = await withEvents(ctx, id);
    expect(events.map((e) => e.text)).toEqual([run.result]);
  });

  it("returns the newest events when a run has very many, and caps how many it will hold", async () => {
    const store = make();
    const ctx = context(store);
    const { id } = await start(ctx);
    for (let i = 0; i < LIMITS_RUNS.maxEventsPerRun; i++) {
      await store.apply(1001, id, { event: { kind: "progress", text: `e${i}`, data: null } }, { now: "2026-12-09T10:00:00.000Z", eventId: `ev_${i}` });
    }
    await expect(call(ctx, "run_update", { id, event: { kind: "progress", text: "one too many" } })).rejects.toMatchObject({ code: "TOO_LARGE" });
    expect((await update(ctx, { id, status: "checking" })).run.status).toBe("checking");
    const got = await store.get(1001, id, LIMITS_RUNS.maxEventsReturned);
    expect(got!.truncated).toBe(true);
    expect(got!.events).toHaveLength(LIMITS_RUNS.maxEventsReturned);
    expect(got!.events.at(-1)!.text).toBe(`e${LIMITS_RUNS.maxEventsPerRun - 1}`);
    // The tool also keeps its result within the client's size limit.
    const tool = await call(ctx, "run_list", { id });
    expect(tool.data!.events_truncated).toBe(true);
    expect(JSON.stringify(tool.data).length).toBeLessThanOrEqual(46_000);
    expect(tool.text.length).toBeLessThanOrEqual(46_000);
    expect((tool.data!.events as RunEvent[]).at(-1)!.text).toBe(`e${LIMITS_RUNS.maxEventsPerRun - 1}`);
  }, 30_000);

  it("keeps a long run list within the client's size limit", async () => {
    const ctx = context(make());
    for (let i = 0; i < 20; i++) {
      const { id } = await start(ctx, { title: `run ${i}` });
      await finish(ctx, { id, status: "done", result: "word ".repeat(700) });
    }
    const out = await call(ctx, "run_list", {});
    expect(out.data!.truncated).toBe(true);
    expect((out.data!.runs as Run[])[0]!.title).toBe("run 19");
    expect(JSON.stringify(out.data).length).toBeLessThanOrEqual(46_000);
  });
});

describe("validation", () => {
  const ctx = () => context(STORES[0]!.make());

  it.each([
    ["an empty title", { title: "  " }],
    ["a long title", { title: "x".repeat(201) }],
    ["a two-line title", { title: "a\nb" }],
    ["a long repo", { title: "t", repo: "x".repeat(201) }],
    ["an unknown status", { title: "t", status: "paused" }],
    ["a long question", { title: "t", needs: { question: "x".repeat(1001) } }],
    ["too many options", { title: "t", needs: { question: "q", options: Array(11).fill("o") } }],
    ["an http chat_url", { title: "t", chat_url: "http://example.com/c" }],
    ["a javascript chat_url", { title: "t", chat_url: "javascript:alert(1)" }],
    ["userinfo in chat_url", { title: "t", chat_url: "https://user@example.com/c" }],
    ["a data needs.url", { title: "t", needs: { question: "q", url: "data:text/html,x" } }],
    ["a NUL character", { title: `a${String.fromCharCode(0)}b` }],
  ])("refuses %s", async (_label, input) => {
    await expect(call(ctx(), "run_start", input)).rejects.toMatchObject({ code: "INVALID_FORMAT" });
  });

  it("takes emoji in every text field, and refuses half of one", async () => {
    const c = ctx();
    const party = "Launch \u{1F389} \u{1F44D}\u{1F3FD} \u{1F1EC}\u{1F1E7}";
    const { id } = await start(c, { title: party, agent: party, repo: party, needs: { question: party, options: [party] } });
    const data = { claim: party, verdict: "verified", evidence: { [party]: party }, checker: party };
    const out = await call(c, "run_update", { id, event: { kind: "check", text: party, data } });
    expect(out.data!.event).toMatchObject({ text: party, data });
    const half = party.slice(0, 8);
    await expect(call(c, "run_update", { id, title: half })).rejects.toThrow(/control characters/);
    await expect(call(c, "run_update", { id, event: { kind: "progress", text: half } })).rejects.toThrow(/control characters/);
    await expect(call(c, "run_update", { id, event: { kind: "progress", data: { note: half } } })).rejects.toThrow(/control characters/);
  });

  it("refuses an event's fields sent beside event, and still takes extra fields it does not know", async () => {
    const c = ctx();
    const { id } = await start(c);
    const loose = { id, status: "checking", kind: "check", data: { claim: "c", verdict: "verified" } };
    await expect(call(c, "run_update", loose)).rejects.toMatchObject({ code: "INVALID_FORMAT", message: expect.stringContaining("inside event") });
    expect((await withEvents(c, id)).run.status).toBe("running");
    expect((await update(c, { id, status: "checking", model: "extra" })).run).toMatchObject({ status: "checking" });
    const end = { id, status: "done", result: "r" };
    await expect(call(c, "run_finish", { ...end, kind: "handback", text: "lost?" })).rejects.toMatchObject({ code: "INVALID_FORMAT", message: expect.stringContaining("inside event") });
    expect((await withEvents(c, id)).run.status).toBe("checking");
    const done = await call(c, "run_finish", { ...end, event: { kind: "handback", text: "kept" } });
    expect(done.data!.event).toMatchObject({ kind: "handback", text: "kept" });
  });

  it("limits event text, data size and data depth", async () => {
    const c = ctx();
    const { id } = await start(c);
    let deep: Record<string, unknown> = { v: 1 };
    for (let i = 0; i < 10; i++) deep = { deep };
    for (const event of [
      { kind: "progress", text: "x".repeat(4001) },
      { kind: "progress", data: { blob: "word ".repeat(2000) } },
      { kind: "progress", data: deep },
      { kind: "gossip", text: "x" },
    ]) {
      await expect(call(c, "run_update", { id, event })).rejects.toMatchObject({ code: "INVALID_FORMAT" });
    }
    await expect(call(c, "run_list", { limit: LIMITS_RUNS.maxListLimit + 1 })).rejects.toMatchObject({ code: "INVALID_FORMAT" });
  });

  it("puts every text field through the privacy filter", async () => {
    const c = ctx();
    const { id } = await start(c);
    const secret = fakeToken();
    const starts = [
      { title: `key ${secret}` },
      { title: "t", repo: secret },
      { title: "t", agent: secret },
      { title: "t", chat_url: `https://example.com/?t=${secret}` },
      { title: "t", needs: { question: `use ${secret}?` } },
      { title: "t", needs: { question: "q", options: ["ok", secret] } },
      { title: "t", needs: { question: "q", url: `https://example.com/${secret}` } },
      // Refused even when the status given means needs would be dropped.
      { title: "t", status: "queued", needs: { question: secret } },
    ];
    for (const input of starts) await expect(call(c, "run_start", input)).rejects.toMatchObject({ code: "PRIVACY_REFUSED" });
    const updates = [
      { event: { kind: "progress", text: secret } },
      { event: { kind: "progress", data: { a: { b: [1, secret] } } } },
      { event: { kind: "progress", data: { [secret]: "key name" } } },
      { event: { kind: "progress", data: { password: ["hunter", "2abc9"].join("") } } },
      { event: { kind: "progress", data: { card: Number(["4111", "1111", "1111", "1111"].join("")) } } },
      { event: { kind: "check", data: { claim: "c", verdict: "verified", evidence: secret } } },
      { title: secret },
    ];
    for (const input of updates) await expect(call(c, "run_update", { id, ...input })).rejects.toMatchObject({ code: "PRIVACY_REFUSED" });
    await expect(call(c, "run_finish", { id, status: "done", result: secret })).rejects.toMatchObject({ code: "PRIVACY_REFUSED" });
    const error = await call(c, "run_update", { id, title: secret }).catch((e: unknown) => e);
    expect(JSON.stringify(error)).not.toContain(secret);
    expect((await withEvents(c, id)).events).toEqual([]);
    expect(await list(c)).toHaveLength(1);
  });

  it("pairs a nested value with every key above it, not only the nearest", async () => {
    const c = ctx();
    const { id } = await start(c);
    const password = ["Tr0ub4", "dor"].join("");
    for (const data of [
      { password: { v: password } },
      { login: { password: [{ now: { v: password } }] } },
      { password: { session_id: password } },
    ]) {
      const event = { kind: "progress", data };
      await expect(call(c, "run_update", { id, event }), JSON.stringify(data)).rejects.toMatchObject({ code: "PRIVACY_REFUSED" });
    }
    const usage = { tokens: { input: 120000, output: 4096 }, login: { user: "alex", ok: true } };
    expect((await update(c, { id, event: { kind: "progress", data: usage } })).event!.data).toEqual(usage);
  });

  it("scans URLs percent-decoded too, however many times they were encoded", async () => {
    const c = ctx();
    const encode = (s: string) => [...s].map((ch) => `%${ch.charCodeAt(0).toString(16)}`).join("");
    const once = encode(fakeToken());
    for (const value of [once, once.replaceAll("%", "%25"), `%zz.${once}`]) {
      const link = `https://example.com/?t=${value}`;
      await expect(call(c, "run_start", { title: "t", chat_url: link })).rejects.toMatchObject({ code: "PRIVACY_REFUSED" });
      await expect(call(c, "run_start", { title: "t", needs: { question: "q", url: link } })).rejects.toMatchObject({ code: "PRIVACY_REFUSED" });
    }
    const fine = "https://example.com/a%20b/100%25?q=caf%C3%A9&next=https%3A%2F%2Fexample.com%2F";
    expect((await start(c, { chat_url: fine })).chat_url).toBe(fine);
  });

  it("accepts session and run ids under an id key, but no known token format there", async () => {
    const c = ctx();
    const { id } = await start(c);
    const session = ["session", "_01", "Q7wErTy2UiOp5AsDf8GhJk3L"].join("");
    for (const data of [{ session_id: session }, { sessionId: session }, { agent: { thread_ids: [session] } }, { session: { id: session } }]) {
      expect((await update(c, { id, event: { kind: "progress", data } })).event!.data).toEqual(data);
    }
    for (const data of [{ session_id: fakeToken() }, { secret_id: session }, { note: session }]) {
      const event = { kind: "progress", data };
      await expect(call(c, "run_update", { id, event }), JSON.stringify(Object.keys(data))).rejects.toMatchObject({ code: "PRIVACY_REFUSED" });
    }
  });
});

describe("D1 store", () => {
  it("creates its tables on first use only, safely when the first calls arrive together", async () => {
    const db = new SqliteD1();
    const contexts = Array.from({ length: 5 }, () => context(new D1RunStore(db)));
    await Promise.all(contexts.map((c) => call(c, "run_start", { title: "t" })));
    expect(await list(contexts[0]!)).toHaveLength(5);
    const before = db.seen.length;
    await call(contexts[0]!, "run_list", {});
    expect(db.seen.slice(before).some((sql) => sql.startsWith("CREATE"))).toBe(false);
  });

  it("is not blocked by an earlier request that ended while creating the tables", async () => {
    // In workerd a promise made by a request that has gone never settles, so it must not be shared.
    const db = new SqliteD1();
    const batch = db.batch.bind(db);
    let first = true;
    db.batch = (s) => {
      if (!first) return batch(s);
      first = false;
      return new Promise(() => {});
    };
    void call(context(new D1RunStore(db)), "run_start", { title: "dropped" }).catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    expect(first).toBe(false);
    expect((await start(context(new D1RunStore(db)))).status).toBe("running");
  });

  it("tries again after a failed table creation", async () => {
    const db = new SqliteD1();
    const batch = db.batch.bind(db);
    let fail = true;
    db.batch = async (s) => {
      if (fail) {
        fail = false;
        throw new Error("D1 is briefly unavailable");
      }
      return batch(s);
    };
    const ctx = context(new D1RunStore(db));
    await expect(call(ctx, "run_list", {})).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    expect((await call(ctx, "run_list", {})).data!.runs).toEqual([]);
  });

  it("scopes every query to the owner and binds every value", async () => {
    const db = new SqliteD1();
    const ctx = context(new D1RunStore(db));
    const run = await start(ctx, { title: "it's a 'quoted' title", repo: "a'; DROP TABLE runs; --" });
    await update(ctx, { id: run.id, event: { kind: "progress", text: "x" } });
    await finish(ctx, { id: run.id, status: "done", result: "ok" });
    await list(ctx, { repo: run.repo, status: "done", parent_id: run.id, open_only: true });
    await withEvents(ctx, run.id);
    const queries = db.seen.filter((sql) => !sql.startsWith("CREATE"));
    for (const sql of queries) {
      expect(sql).toMatch(/owner/);
      expect(sql).not.toContain("DROP TABLE");
    }
    expect((await list(ctx))[0]!.repo).toBe("a'; DROP TABLE runs; --");
  });

  it("uses an index for each list query", async () => {
    const db = new SqliteD1();
    const ctx = context(new D1RunStore(db));
    await list(ctx);
    const plan = (where: string) =>
      (db.db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM runs WHERE ${where} ORDER BY updated_at DESC, rowid DESC LIMIT 5`).all() as { detail: string }[])
        .map((r) => r.detail)
        .join(" ");
    expect(plan("owner = 1")).toContain("USING INDEX runs_by_updated");
    expect(plan("owner = 1")).not.toContain("TEMP B-TREE");
    expect(plan("owner = 1 AND repo = 'x'")).toContain("USING INDEX runs_by_repo");
    expect(plan("owner = 1 AND parent_id = 'x'")).toContain("USING INDEX runs_by_parent");
  });
});

describe("oneLine", () => {
  it("never cuts an emoji in half", () => {
    const cut = oneLine(`${"a".repeat(156)}\u{1F389} and more`, 160);
    expect(cut).toBe(`${"a".repeat(156)}...`);
  });
});
