// What the tools say about a line's status when a change is planned for a later day, when only the old value of a key
// matches the words of a search, when a model never answers, and when the branch is not there. Fictional data only.
/* eslint-disable @typescript-eslint/no-explicit-any -- tool results, read at will */
import { describe, expect, it, vi } from "vitest";
import * as updates from "../src/core/retrieval/updates.ts";
import { buildCorpus, searchMemory } from "../src/core/retrieval/index.ts";
import { parseMemoryFile } from "../src/core/format.ts";
import { outputSchemaFor } from "../src/mcp/output-schemas.ts";
import { TOOLS } from "../src/core/tools.ts";
import type { RetrievalDeps, ToolContext } from "../src/core/types.ts";
import { GitHubStore } from "../src/store/github.ts";
import { InMemoryStore } from "../src/store/memory.ts";
import { FakeGitHub } from "./github-fake.ts";

vi.mock("../src/core/retrieval/updates.ts", async (load) => {
  const real = await load<typeof updates>();
  return { ...real, gradeUpdate: vi.fn(real.gradeUpdate) };
});

const NOW = new Date("2026-12-01T12:00:00Z");
const file = (lines: string[], name = "Home"): string => `---\nname: ${name}\ndescription: d\n---\n${lines.join("\n")}\n`;

async function setup(files: Record<string, string>, retrieval?: RetrievalDeps) {
  const store = new InMemoryStore();
  await store.seed(files);
  const ctx: ToolContext = { store, actor: { client: "c", user: "u" }, now: () => NOW, ...(retrieval ? { retrieval } : {}) };
  const call = async (name: string, input: Record<string, unknown>): Promise<{ text: string; data: any }> => {
    const r = (await TOOLS.find((t) => t.name === name)!.handler(ctx, input)) as { text: string; data: any };
    expect(outputSchemaFor(name)?.safeParse(r.data).success ?? true).toBe(true);
    return r;
  };
  return { store, ctx, call };
}

const RENT = "areas/home.md";
const rent = (): Record<string, string> => ({ [RENT]: file(["- [stated] Rent is 700 pounds. <!-- at:2026-10-01 key:home.rent -->"]) });

describe("a change planned for a later day", () => {
  async function planned() {
    const s = await setup(rent());
    const reply = await s.call("memory_supersede", { path: RENT, key: "home.rent", new_line: "[stated] Rent is 800 pounds.", from: "2026-12-20" });
    const id = reply.data.new_line.line_id as string;
    const old = reply.data.superseded.line_id as string;
    const lines = async (input: object): Promise<string[]> => (await s.call("memory_search", { query: "rent", ...input })).text.split("\n").filter((l) => /^\d+\. /.test(l));
    return { ...s, reply, id, old, lines };
  }

  it("is told by search as it stands on the date asked about", async () => {
    const { id, lines } = await planned();
    const [now] = await lines({});
    expect(now).toContain("700 pounds");
    expect(now).toMatch(new RegExp(`\\(current until 2026-12-20, then ${id}\\)$`));
    const both = await lines({ include_history: true });
    expect(both.find((l) => l.includes("700"))).toMatch(new RegExp(`\\(current until 2026-12-20, then ${id}\\)$`));
    expect(both.find((l) => l.includes("800"))).toMatch(/\(not current: starts 2026-12-20\)$/);
    const later = await lines({ include_history: true, as_of: "2026-12-25" });
    expect(later.find((l) => l.includes("700"))).toMatch(new RegExp(`\\(superseded by ${id}\\)$`));
    expect(later.find((l) => l.includes("800"))).not.toMatch(/current|superseded|ended/);
    const before = await lines({ include_history: true, as_of: "2026-09-01" });
    expect(before.find((l) => l.includes("700"))).toMatch(/\(not current: starts 2026-10-01\)$/);
  });

  it("is told by search for a line that only has an end date", async () => {
    const { call } = await setup({ [RENT]: file(["- [stated] The lease rent offer runs. <!-- at:2026-10-01 until:2026-12-31 -->", "- [stated] The old rent offer. <!-- at:2026-10-01 until:2026-11-01 -->"]) });
    const { text } = await call("memory_search", { query: "rent offer", include_history: true });
    expect(text).toMatch(/lease rent offer runs\..*\(current until 2026-12-31\)/);
    expect(text).toMatch(/old rent offer\..*\(ended 2026-11-01\)/);
  });

  it("is told by memory_supersede: the old line is no history yet", async () => {
    const { reply, id, old, call } = await planned();
    expect(reply.text).toContain(`${old} stays current until 2026-12-20, then ${id} takes its place.`);
    expect(reply.text).not.toMatch(/Superseded|history/);
    await expect(call("memory_supersede", { path: RENT, line_id: old, new_line: "[stated] Rent is 900 pounds." })).rejects.toThrow(
      new RegExp(`${old} in areas/home\\.md is current until 2026-12-20, and ${id} is planned to replace it\\.`),
    );
  });

  it("is told by a save that names the line", async () => {
    const { id, old, call } = await planned();
    const { data } = await call("memory_save_session", { facts: [{ text: "Rent is 900 pounds.", tag: "stated", path: RENT, replaces: old }] });
    expect(data.results[0].action).toBe("needs_decision");
    expect(data.results[0].reason).toContain(`is current until 2026-12-20, when ${id} takes its place`);
    expect(data.results[0].reason).not.toMatch(/no longer current/);
    const named = await call("memory_save_session", { facts: [{ text: "Rent is 700 pounds.", tag: "stated", path: RENT, replaces: "none", stored_line_id: old }] });
    expect(named.data.results[0].reason ?? "").not.toMatch(/is not current/);
  });

  it("is told by memory_read and the brief", async () => {
    const { call } = await planned();
    const { text } = await call("memory_read", { path: RENT });
    expect(text).toMatch(/800 pounds.*\[not current on 2026-12-01: starts 2026-12-20\]/);
    expect(text).not.toMatch(/700 pounds.*\[not current/);
    expect((await call("memory_brief", { task: "pay the rent" })).data.brief).toMatch(/Rent is 700 pounds\. \[.*until 2026-12-20\]\n\s+- from 2026-12-20: Rent is 800 pounds\./);
  });
});

describe("an old value of a key", () => {
  const PATH = "areas/app.md";
  const old = "- [stated] The launch is on 3 March 2027. <!-- at:2026-10-01 key:app.launch -->";
  const newer = "- [stated] Go-live moved to 9 May 2027. <!-- at:2026-11-20 key:app.launch -->";

  it("never appears without the newer one, also when that one does not match the words", async () => {
    const { call } = await setup({ [PATH]: file([old, newer, "- [stated] The launch party is in Hull. <!-- at:2026-10-02 -->"], "App") });
    const { data, text } = await call("memory_search", { query: "launch March" });
    expect(data.results[0].text).toContain("9 May 2027");
    expect(data.results[0].older_same_key.map((o: any) => o.text)).toEqual(["The launch is on 3 March 2027."]);
    expect(data.results.filter((r: any) => r.text.includes("3 March"))).toEqual([]);
    expect(text).toContain("older line with the same key in this file");
  });

  it("is found far down the results too", async () => {
    // 80 lines rank above it, more than the check for similar lines looks at.
    const many = Array.from({ length: 80 }, (_, i) => `- [stated] Launch note launch launch ${i}. <!-- at:2026-10-01 -->`);
    const { store } = await setup({ [PATH]: file([...many, old, newer], "App") });
    const out = await searchMemory(await store.snapshot(), { text: "launch", limit: 100, now: NOW }, undefined);
    const all = [...out.results.map((r) => r.doc), ...out.results.flatMap((r) => (r.compareWith ?? []).map((c) => c.doc))];
    expect(all.some((d) => d.text.includes("3 March"))).toBe(false);
    expect(out.results).toHaveLength(81);
    expect(out.results.find((r) => r.doc.text.includes("9 May 2027"))!.olderSameKey!.map((r) => r.doc.text)).toEqual(["The launch is on 3 March 2027."]);
  });

  it("stays alone when the other line is in another file, not current, or only inferred", async () => {
    for (const other of [newer.replace("at:2026-11-20", "at:2026-11-20 until:2026-11-25"), newer.replace("[stated]", "[inferred]"), newer.replace("app.launch", "app.golive")]) {
      const { call } = await setup({ [PATH]: file([old, other], "App"), "areas/other.md": file([newer], "Other") });
      const { data } = await call("memory_search", { query: "launch March", prefix: PATH });
      expect(data.results[0].text).toContain("3 March 2027");
      expect(data.results[0]).not.toHaveProperty("older_same_key");
    }
  });
});

describe("a model that never answers", () => {
  const never = (): Promise<never> => new Promise(() => {});
  const embedder = { model: "m", dimensions: 2, embed: async (t: string[]) => t.map(() => new Float32Array([1, 0])) };
  const index = { query: async () => [], upsert: async () => {}, deleteByIds: async () => {}, idsForPath: async () => [] };

  it.each<[string, RetrievalDeps]>([
    ["embedder", { embedder: { ...embedder, embed: never }, index }],
    ["vector index", { embedder, index: { ...index, query: never } }],
    ["reranker", { embedder, index, reranker: { model: "r", rerank: never } }],
  ])("costs a few seconds, not the search: %s", async (what, retrieval) => {
    const { call } = await setup(rent(), retrieval);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The store hashes in the background, so the wait starts a little after the call: real time (Date) bounds this loop.
    const settle = async <T>(work: Promise<T>): Promise<T> => {
      let done = false;
      void work.finally(() => (done = true));
      for (const end = Date.now() + 4000; !done && Date.now() < end; ) {
        await new Promise((r) => setImmediate(r));
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(done).toBe(true);
      return work;
    };
    try {
      const { data } = await settle(call("memory_search", { query: "rent" }));
      expect(data.results[0].text).toContain("700 pounds");
      expect(data.degraded).toMatch(what === "reranker" ? /reranker did not answer within \d seconds/i : /Semantic search did not answer within \d seconds.*lexical \(BM25\)/);
      expect(vi.getTimerCount()).toBe(0);
      expect((await settle(call("memory_brief", { task: "pay the rent" }))).data.brief).toContain("700 pounds");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("work that grows with the file, not with its square", () => {
  it("compares each stored fact as one object, whatever the number of new lines", async () => {
    const { call } = await setup({ [RENT]: file(Array.from({ length: 30 }, (_, i) => `- [stated] Lamp ${i} costs ${i} pounds. <!-- at:2026-10-01 -->`)) });
    const spy = vi.mocked(updates.gradeUpdate);
    spy.mockClear();
    await call("memory_append", { path: RENT, lines: Array.from({ length: 20 }, (_, i) => `[stated] Lamp ${i} costs ${i + 100} pounds.`) });
    expect(spy.mock.calls.length).toBe(600);
    expect(new Set(spy.mock.calls.map(([older]) => older)).size).toBe(30);
  });

  it("numbers repeated lines without counting from the start each time, and gives the same ids", () => {
    const n = 1500;
    const has = vi.spyOn(Set.prototype, "has");
    try {
      const plain = buildCorpus({ head: "same", files: [{ path: "topics/a.md", version: "v", content: file(Array.from({ length: n }, () => "Same words.")) }] }, NOW);
      const facts = parseMemoryFile(file(Array.from({ length: n }, () => "- [stated] Same fact."))).facts;
      const calls = has.mock.calls.length;
      for (const ids of [plain.filter((d) => !d.fileLevel).map((d) => d.lineId), facts.map((f) => f.id)]) {
        expect(ids).toEqual(ids.map((_, i) => (i === 0 ? ids[0] : `${ids[0]}-${i + 1}`)));
      }
      expect(calls).toBeLessThan(40 * n);
    } finally {
      has.mockRestore();
    }
  });

  it("skips a number that another line claims", () => {
    const { facts } = parseMemoryFile(file(["- [stated] A b. <!-- id:Laaaa1 -->", "- [stated] C d. <!-- id:Laaaa1 -->", "- [stated] E f. <!-- id:Laaaa1-3 -->", "- [stated] G h. <!-- id:Laaaa1-3 -->", "- [stated] I j. <!-- id:Laaaa1 -->"]));
    expect(facts.map((f) => f.id)).toEqual(["Laaaa1", "Laaaa1-2", "Laaaa1-3", "Laaaa1-4", "Laaaa1-5"]);
  });
});

describe("a branch that is not there", () => {
  const spoilt = (repository: object) => {
    const gh = new FakeGitHub({});
    gh.answer = () => ({ data: { repository } });
    const store = new GitHubStore({ owner: "a", repo: "m", branch: "mian", token: "SYNTH", apiBase: "https://x.test", sleep: async () => {}, fetch: gh.fetch as typeof fetch, cacheTtlMs: 0 });
    const ctx: ToolContext = { store, actor: { client: "c", user: "u" }, now: () => NOW };
    return { gh, call: (name: string, input: object) => TOOLS.find((t) => t.name === name)!.handler(ctx, input as Record<string, unknown>) as Promise<any> };
  };
  const READS: [string, object][] = [
    ["memory_search", { query: "tea" }],
    ["memory_list", {}],
    ["memory_brief", { task: "tea with Dana" }],
    ["memory_save_session", { facts: [{ text: "Dana Wray swims.", tag: "stated", path: "people/dana.md" }] }],
  ];

  it.each(READS)("is named by %s, not taken for an empty memory", async (tool, input) => {
    const { call } = spoilt({ isEmpty: false, ref: null });
    await expect(call(tool, input)).rejects.toMatchObject({ message: expect.stringMatching(/no branch "mian"/), hint: expect.stringMatching(/MEMORY_BRANCH/) });
  });

  it.each(READS.slice(0, 3))("is an empty memory for %s while the repository has no commits", async (tool, input) => {
    await expect(spoilt({ isEmpty: true, ref: null }).call(tool, input)).resolves.toBeDefined();
  });

  it("is not guessed at when GitHub does not say", async () => {
    await expect(spoilt({ ref: null }).call("memory_list", {})).rejects.toThrow(/left out whether/);
  });

  it("is named when one file is read or added to", async () => {
    const fetch404 = async (): Promise<Response> => Response.json({ message: "No commit found for the ref mian" }, { status: 404 });
    const store = new GitHubStore({ owner: "a", repo: "m", branch: "mian", token: "SYNTH", apiBase: "https://x.test", fetch: fetch404 as typeof fetch });
    await expect(store.get("people/dana.md")).rejects.toThrow(/no branch "mian"/);
  });
});
