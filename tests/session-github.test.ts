// A session save, its undo and a nightly tidy through the real GitHubStore against a fake GitHub, counting requests:
// a Worker on the free plan may make 50 per call. Fictional data only.
import { describe, expect, it } from "vitest";
import { runTidy, tidyLogPath } from "../src/core/session/tidy.ts";
import { SESSION_TOOLS } from "../src/core/session-tools.ts";
import type { ToolContext } from "../src/core/types.ts";
import { GitHubStore } from "../src/store/github.ts";
import { FakeGitHub } from "./github-fake.ts";

const TOKEN = ["github", "pat", "SYNTHETIC", "session"].join("_");
const NOW = new Date("2026-12-10T03:17:00Z");

const SEED = {
  "areas/snoozly.md":
    "---\nname: Snoozly\ndescription: The sleep app\n---\n- [stated] Snoozly launches on 3 March 2027. <!-- by:x at:2026-11-02 -->\n- [stated] Snoozly has a web app. <!-- by:x at:2026-11-02 -->\n- [inferred] Snoozly has a web app. <!-- by:x at:2026-11-09 -->\n",
};

function setup() {
  const gh = new FakeGitHub(SEED);
  const store = new GitHubStore({ owner: "alice", repo: "memory", token: TOKEN, apiBase: "https://api.example.test", sleep: async () => {}, fetch: gh.fetch as typeof fetch });
  const ctx: ToolContext = { store, actor: { client: "claude-work", user: "alex" }, now: () => NOW };
  const call = (name: string, input: Record<string, unknown>) => SESSION_TOOLS.find((t) => t.name === name)!.handler(ctx, input);
  return { gh, store, call };
}

/** Two Worker isolates over one repository. B has just cached a snapshot, which A's writes do not drop. */
async function isolates() {
  const gh = new FakeGitHub(SEED);
  const isolate = () => {
    const store = new GitHubStore({ owner: "alice", repo: "memory", token: TOKEN, apiBase: "https://api.example.test", sleep: async () => {}, fetch: gh.fetch as typeof fetch });
    const ctx: ToolContext = { store, actor: { client: "claude-work", user: "alex" }, now: () => NOW };
    const call = async (name: string, input: Record<string, unknown>) =>
      (await SESSION_TOOLS.find((t) => t.name === name)!.handler(ctx, input)).data as { save_id: string; results: Array<{ action: string; id: string; similar?: Array<{ text: string }> }> };
    return { store, call, save: (fact: Record<string, unknown>, more = {}) => call("memory_save_session", { facts: [{ tag: "stated", ...fact }], ...more }) };
  };
  const [a, b] = [isolate(), isolate()];
  await b.store.snapshot();
  return { gh, a, b };
}

describe("another isolate with an older snapshot", () => {
  it("undoes a save made a moment ago", async () => {
    const { gh, a, b } = await isolates();
    const { save_id } = await a.save({ text: "Snoozly launches on 14 April 2027.", replaces: "Snoozly launches on 3 March 2027." });
    await b.call("memory_undo", { save_id });
    expect(gh.files.get("areas/snoozly.md")).toBe(SEED["areas/snoozly.md"]);
  });

  it("undoes a save that created a file", async () => {
    const { gh, a, b } = await isolates();
    const { save_id } = await a.save({ text: "Dana Wray designs lamps.", path: "people/dana-wray.md" });
    await b.call("memory_undo", { save_id });
    expect(gh.files.has("people/dana-wray.md")).toBe(false);
  });

  it("saves a fact again after its save was undone elsewhere, in a dry run too", async () => {
    const { gh, a, b } = await isolates();
    const fact = { text: "Snoozly has a family plan." };
    const { save_id } = await a.save(fact);
    await b.store.snapshot({ fresh: true });
    await a.call("memory_undo", { save_id });
    expect((await b.save(fact, { dry_run: true })).results[0]!.action).toBe("added");
    await a.store.snapshot({ fresh: true });
    expect((await b.save(fact)).results[0]!.action).toBe("added");
    expect(gh.files.get("areas/snoozly.md")).toContain("family plan");
  });

  it("knows an id another isolate has just returned", async () => {
    const { a, b } = await isolates();
    const { id } = (await a.save({ text: "Snoozly has a family plan." })).results[0]!;
    const fact = { text: "Snoozly has a family plan for five.", replaces: id };
    expect((await b.save(fact, { dry_run: true })).results[0]!.action).toBe("superseded");
    expect((await b.save(fact)).results[0]!.action).toBe("superseded");
  });

  it("notes that two lines are both true on the memory as it is now", async () => {
    const { a, b } = await isolates();
    const fact = { text: "Snoozly has a family plan." };
    await a.save(fact);
    expect((await b.save({ ...fact, replaces: "none" })).results[0]!.action).toBe("already_known");
  });

  it("tidies the memory as it is now", async () => {
    const { gh, a, b } = await isolates();
    // Someone removes the copy by hand, long enough ago for the tidy to run, but after this isolate's snapshot.
    gh.files.set("areas/snoozly.md", `${SEED["areas/snoozly.md"].split("\n").slice(0, 6).join("\n")}\n`);
    gh.head++;
    expect(await runTidy({ store: b.store, now: NOW })).toEqual({ status: "skipped", why: "nothing to tidy" });
    expect(gh.requests.at(-1)).not.toBe("commit");
    void a;
  });
});

describe("on GitHub", () => {
  it("saves with four requests, three once this month has a tidy log, and undoes with three", async () => {
    const { gh, call } = setup();
    const out = await call("memory_save_session", { facts: [{ text: "Snoozly launches on 14 April 2027.", tag: "stated", replaces: "Snoozly launches on 3 March 2027." }] });
    expect(out.data).toMatchObject({ commit: "h2", results: [{ action: "superseded" }] });
    expect(gh.requests).toEqual(["snapshot", "commit", `get ${tidyLogPath(NOW)}`, "get evals/tidy/2026-11.jsonl"]);
    expect(gh.subject).toMatch(/^memory: memory_save_session sv_2026-12-10_[0-9a-f]{8} \(1 fact\)$/);
    gh.requests = [];
    const undo = await call("memory_undo", { save_id: out.data!.save_id });
    expect(undo.data).toMatchObject({ commit: "h3" });
    expect(gh.requests).toHaveLength(3);
    expect(gh.files.get("areas/snoozly.md")).toBe(SEED["areas/snoozly.md"]);
  });

  it("tidies with six requests, then skips with one until something else is written", async () => {
    const { gh, store } = setup();
    expect(await runTidy({ store, now: NOW })).toMatchObject({ status: "done", commit: "h2", plan: { folded: [{ path: "areas/snoozly.md" }] } });
    expect(gh.requests).toEqual(["last commit", "snapshot", `get ${tidyLogPath(NOW)}`, "get evals/tidy/keep.json", "last commit", "commit"]);
    gh.requests = [];
    expect(await runTidy({ store, now: new Date("2026-12-11T03:17:00Z") })).toEqual({ status: "skipped", why: "nothing has changed since the last tidy" });
    expect(gh.requests).toEqual(["last commit"]);
  });

  it("does not tidy while someone is working", async () => {
    const { gh, store } = setup();
    gh.at = "2026-12-10T03:05:00Z";
    expect((await runTidy({ store, now: NOW })).status).toBe("skipped");
    expect(gh.requests).toEqual(["last commit"]);
  });
});
