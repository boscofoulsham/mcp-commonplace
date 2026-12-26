// A session save, its undo and a nightly tidy through the real GitHubStore against a fake GitHub, counting requests:
// a Worker on the free plan may make 50 per call. Fictional data only.
import { describe, expect, it } from "vitest";
import { runTidy, tidyLogPath } from "../src/core/session/tidy.ts";
import { SESSION_TOOLS } from "../src/core/session-tools.ts";
import type { ToolContext } from "../src/core/types.ts";
import { COMMIT_MUTATION, GitHubStore, base64ToUtf8, utf8ToBase64 } from "../src/store/github.ts";
import { gitBlobSha } from "../src/store/memory.ts";
import { snapshotAnswer, type TreeNode } from "./snapshot-fake.ts";

const TOKEN = ["github", "pat", "SYNTHETIC", "session"].join("_");
const NOW = new Date("2026-12-10T03:17:00Z");

class FakeGitHub {
  requests: string[] = [];
  head = 1;
  subject = "memory: memory_append areas/snoozly.md";
  at = "2026-12-09T10:00:00Z";
  readonly files: Map<string, string>;
  constructor(files: Record<string, string>) {
    this.files = new Map(Object.entries(files));
  }
  private async tree(prefix: string): Promise<TreeNode[]> {
    const names = new Set([...this.files.keys()].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length).split("/")[0]!));
    return Promise.all(
      [...names].map(async (name) => {
        const text = this.files.get(prefix + name);
        return text === undefined
          ? { name, type: "tree", mode: 0o040000, object: { entries: await this.tree(`${prefix}${name}/`) } }
          : { name, type: "blob", mode: 0o100644, object: { oid: await gitBlobSha(text), text, isTruncated: false, isBinary: false, byteSize: text.length } };
      }),
    );
  }
  fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    if (!u.pathname.endsWith("/graphql")) {
      const path = decodeURIComponent(u.pathname.split("/contents/")[1]!);
      this.requests.push(`get ${path}`);
      const text = this.files.get(path);
      return text === undefined ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json({ type: "file", encoding: "base64", content: utf8ToBase64(text), sha: await gitBlobSha(text) });
    }
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { input: { expectedHeadOid: string; message: { headline: string }; fileChanges: { additions: Array<{ path: string; contents: string }>; deletions: Array<{ path: string }> } } } };
    const snapshot = snapshotAnswer(query, variables as unknown as Record<string, string>, `h${this.head}`, await this.tree(""));
    if (snapshot) {
      this.requests.push("snapshot");
      return Response.json(snapshot);
    }
    if (query === COMMIT_MUTATION) {
      this.requests.push("commit");
      if (variables.input.expectedHeadOid !== `h${this.head}`) return Response.json({ errors: [{ type: "STALE_DATA", message: "stale" }] });
      for (const a of variables.input.fileChanges.additions) this.files.set(a.path, base64ToUtf8(a.contents));
      for (const d of variables.input.fileChanges.deletions) this.files.delete(d.path);
      this.subject = variables.input.message.headline;
      return Response.json({ data: { createCommitOnBranch: { commit: { oid: `h${++this.head}` } } } });
    }
    this.requests.push("last commit");
    return Response.json({ data: { repository: { ref: { target: { oid: `h${this.head}`, committedDate: this.at, messageHeadline: this.subject } } } } });
  };
}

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
