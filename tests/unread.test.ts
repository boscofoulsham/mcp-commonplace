// "Could not read" is never "does not exist": a file that is in the repository but whose text the store cannot get is
// never written over, edited or taken for missing, and the tools that read everything name it. Fictional data only.
/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub's answers and tool results, spoilt or read at will */
import { mkdtemp, readFile, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { recordPath } from "../src/core/session/record.ts";
import { parseKeep, runTidy } from "../src/core/session/tidy.ts";
import { TOOLS } from "../src/core/tools.ts";
import type { FileDeps, ToolContext } from "../src/core/types.ts";
import { FsStore } from "../src/store/fs.ts";
import { GitHubStore } from "../src/store/github.ts";
import { InMemoryStore } from "../src/store/memory.ts";
import { FakeGitHub } from "./github-fake.ts";
import type { TreeNode } from "./snapshot-fake.ts";

const NOW = new Date("2026-12-10T12:00:00Z");
const DANA = "---\nname: Dana\ndescription: d\n---\n- [stated] Dana Wray lives in Leeds. <!-- by:x at:2026-01-01 -->\n";
const TOM = "---\nname: Tom\ndescription: t\n---\n- [stated] Tom Hale likes jazz. <!-- by:x at:2026-01-01 -->\n";
const FACT = { text: "Dana Wray moved to York.", tag: "stated", path: "people/dana.md" };

function setup(files: Record<string, string> = { "people/dana.md": DANA, "people/tom.md": TOM }) {
  const gh = new FakeGitHub(files);
  gh.at = "2026-01-01T00:00:00Z";
  const store = new GitHubStore({ owner: "a", repo: "m", token: "SYNTH", apiBase: "https://x.test", sleep: async () => {}, fetch: gh.fetch as typeof fetch, cacheTtlMs: 0 });
  const ctx: ToolContext = { store, actor: { client: "c1", user: "u" }, now: () => NOW };
  const call = (name: string, input: Record<string, unknown>): Promise<{ text: string; data: any }> => TOOLS.find((t) => t.name === name)!.handler(ctx, input) as Promise<{ text: string; data: any }>;
  return { gh, store, ctx, call };
}

/** Everything in the repository, to see that a refused write changed nothing. */
const all = (gh: FakeGitHub): string => JSON.stringify([gh.head, ...gh.files]);

const blob = (change: object | null) => (path: string, n: TreeNode): TreeNode => (path === "people/dana.md" ? { ...n, object: change === null ? null : { ...n.object, ...change } } : n);
const WAYS: Record<string, (gh: FakeGitHub) => void> = {
  "binary file": (gh) => void (gh.node = blob({ isBinary: true, text: null })),
  "file without text": (gh) => void (gh.node = blob({ text: null })),
  "file without an object": (gh) => void (gh.node = blob(null)),
  "symbolic link": (gh) => void (gh.node = (p, n) => (p === "people/dana.md" ? { ...n, mode: 0o120000 } : n)),
  submodule: (gh) => void (gh.node = (p, n) => (p === "people/dana.md" ? { ...n, type: "commit", mode: 0o160000, object: null } : n)),
  "file that is not UTF-8": (gh) => gh.addBytes("people/dana.md", Buffer.concat([Buffer.from(DANA), Buffer.from([0x2d, 0x20, 0xe9, 0x0a])])),
};

describe.each(Object.entries(WAYS))("a %s", (_, spoil) => {
  it("is not written over by a save or its dry run", async () => {
    const { gh, call } = setup();
    spoil(gh);
    const before = all(gh);
    for (const dry_run of [false, true]) {
      await expect(call("memory_save_session", { facts: [FACT], dry_run })).rejects.toThrow(/people\/dana\.md is in the memory repository but could not be read/);
    }
    expect(all(gh)).toBe(before);
  });

  it("does not stop a save in another file, which names it", async () => {
    const { gh, call } = setup();
    spoil(gh);
    const { text, data } = await call("memory_save_session", { facts: [{ text: "Tom Hale plays chess.", tag: "stated", path: "people/tom.md" }] });
    expect(data.results[0].action).toBe("added");
    expect(data.warning).toMatch(/people\/dana\.md/);
    expect(text).toContain(data.warning);
  });

  it("is not deleted or rewritten by an undo", async () => {
    const { gh, call } = setup();
    const { data } = await call("memory_save_session", { facts: [FACT] });
    spoil(gh);
    const before = all(gh);
    await expect(call("memory_undo", { save_id: data.save_id })).rejects.toThrow(/people\/dana\.md is in the memory repository but could not be read/);
    expect(all(gh)).toBe(before);
  });

  it("is left alone by the tidy", async () => {
    const twice = "- [stated] Tom Hale likes jazz. <!-- by:x at:2026-01-01 -->\n";
    const { gh, store } = setup({ "people/dana.md": DANA + DANA.split("\n")[4] + "\n", "people/tom.md": TOM + twice });
    spoil(gh);
    const old = gh.files.get("people/dana.md");
    const out = await runTidy({ store, now: NOW });
    expect(out.status === "done" && out.plan.folded.map((f) => f.path)).toEqual(["people/tom.md"]);
    expect(gh.files.get("people/dana.md")).toBe(old);
  });

  it.each([
    ["memory_search", { query: "Dana" }],
    ["memory_list", {}],
    ["memory_brief", { task: "Write to Dana" }],
  ])("is named once by %s", async (tool, input) => {
    const { gh, call } = setup();
    expect((await call(tool, input)).data).not.toHaveProperty("warning");
    spoil(gh);
    const { text, data } = await call(tool, input);
    expect(data.warning).toMatch(/could not be read: people\/dana\.md \(/);
    expect(text.split("people/dana.md (").length).toBe(2);
  });
});

describe("a file read on its own", () => {
  it("is refused by every tool that edits it when it is not UTF-8", async () => {
    const { gh, call } = setup();
    WAYS["file that is not UTF-8"]!(gh);
    const before = all(gh);
    for (const [tool, input] of [
      ["memory_append", { path: "people/dana.md", lines: ["[stated] Dana Wray likes tea."] }],
      ["memory_str_replace", { path: "people/dana.md", old: "Leeds", new: "York", version: "a".repeat(40) }],
      ["memory_supersede", { path: "people/dana.md", line_id: "L5c1e02aa", new_line: "[stated] Dana Wray lives in York." }],
      ["memory_read", { path: "people/dana.md" }],
    ] as const) {
      await expect(call(tool, input), tool).rejects.toThrow(/could not be read: it is not valid UTF-8/);
    }
    await expect(call("memory_write", { path: "people/dana.md", content: DANA })).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    expect(all(gh)).toBe(before);
  });

  it("keeps a byte order mark, and reads past it", async () => {
    const { gh, store, call } = setup();
    gh.files.set("people/dana.md", `\uFEFF${DANA}`);
    expect((await store.get("people/dana.md"))?.content).toBe(`\uFEFF${DANA}`);
    expect((await call("memory_read", { path: "people/dana.md" })).data.frontmatter.name).toBe("Dana");
    const { data } = await call("memory_save_session", { facts: [FACT] });
    expect(gh.files.get("people/dana.md")!.startsWith("\uFEFF---\nname: Dana\n")).toBe(true);
    await call("memory_undo", { save_id: data.save_id });
    expect(gh.files.get("people/dana.md")).toBe(`\uFEFF${DANA}`);
    await call("memory_append", { path: "people/dana.md", lines: ["[stated] Dana Wray likes tea."] });
    expect(gh.files.get("people/dana.md")!.split("name: Dana").length).toBe(2);
  });

  it("may hold the replacement character itself", async () => {
    const { gh, call } = setup({ "people/dana.md": `${DANA}- [stated] Dana Wray saw \uFFFD in a log. <!-- by:x at:2026-01-01 -->\n` });
    const { data } = await call("memory_save_session", { facts: [FACT] });
    expect(data).not.toHaveProperty("warning");
    expect(gh.files.get("people/dana.md")).toContain("saw \uFFFD in");
  });
});

describe("an answer with a part missing", () => {
  it.each<[string, (j: any) => void, RegExp]>([
    ["no tree", (j) => void (j.data.repository.ref.target.tree = null), /left out the list of files/],
    ["no root entries", (j) => void (j.data.repository.ref.target.tree.entries = null), /left out the list of files/],
    ["no target", (j) => void (j.data.repository.ref.target = null), /left out the list of files/],
    ["a folder without entries", (j) => void (j.data.repository.people.entries = null), /left out what is in the folder people\//],
    ["a folder that is null", (j) => void (j.data.repository.people = null), /left out the folder people\//],
  ])("is an error, not an empty memory: %s", async (_, spoil, message) => {
    const { gh, call } = setup();
    gh.answer = (j) => {
      const copy = structuredClone(j);
      spoil(copy);
      return copy;
    };
    const before = all(gh);
    await expect(call("memory_save_session", { facts: [FACT] })).rejects.toThrow(message);
    await expect(call("memory_search", { query: "Dana" })).rejects.toThrow(message);
    expect(all(gh)).toBe(before);
  });

  it("does not make a file free that the list left out", async () => {
    const { gh, call } = setup();
    gh.node = (p, n) => (p === "people/dana.md" ? undefined : n);
    const before = all(gh);
    await expect(call("memory_save_session", { facts: [FACT] })).rejects.toThrow(/people\/dana\.md is in the memory repository/);
    expect(all(gh)).toBe(before);
  });
});

describe("documents and stored files", () => {
  const doc = { title: "Plan", description: "The plan", text: "one\n", source_url: "https://example.com/plan", source_type: "web" };

  it("does not replace, extend or delete a document it could not read", async () => {
    const { gh, call } = setup();
    const { data } = await call("memory_save_document", doc);
    gh.node = (p, n) => (p === "docs/plan/index.md" ? { ...n, object: { ...n.object, text: null } } : n);
    const before = all(gh);
    await expect(call("memory_save_document", { ...doc, text: "two\n" })).rejects.toThrow(/could not be read/);
    await expect(call("memory_save_document", { ...doc, text: "two\n", append_to_version: data.version })).rejects.toThrow(/could not be read/);
    await expect(call("memory_delete_document", { path: "docs/plan/index.md", version: data.version })).rejects.toThrow(/could not be read/);
    expect(all(gh)).toBe(before);
  });

  it("removes no stored bytes while a file that may name them is unread", async () => {
    const key = `files/deck/${"a".repeat(32)}`;
    const other = `files/kept/${"b".repeat(32)}`;
    const { gh, ctx, call } = setup({ "people/tom.md": `${TOM}- [stated] The deck is ${other}. <!-- by:x at:2026-01-01 -->\n`, "notes/old.md": `see ${key}` });
    const deleted: string[] = [];
    ctx.files = {
      urlSecret: "synthetic",
      principal: "u",
      blobs: { list: async () => ({ objects: [{ key, size: 3, uploaded: new Date("2026-01-01T00:00:00Z") }] }), delete: async (k: string | string[]) => void deleted.push(...[k].flat()) },
    } as unknown as FileDeps;
    gh.node = (p, n) => (p === "notes/old.md" ? { ...n, object: null } : n);
    expect((await call("memory_clean_up_files", {})).data.warning).toMatch(/notes\/old\.md/);
    await expect(call("memory_clean_up_files", { dry_run: false })).rejects.toThrow(/notes\/old\.md is in the memory repository but could not be read/);
    expect(deleted).toEqual([]);
  });
});

describe("the answer to a commit is lost", () => {
  const lost: Record<string, () => Response> = {
    "every try says 502": () => new Response("bad gateway", { status: 502 }),
    "the connection closes": () => {
      throw new Error("socket closed");
    },
  };
  it.each(Object.entries(lost))("a save finds its record: %s", async (_, answer) => {
    const { gh, call } = setup();
    gh.committed = answer;
    const { data } = await call("memory_save_session", { facts: [FACT] });
    expect(data.results[0].action).toBe("added");
    gh.committed = () => undefined;
    const undone = await call("memory_undo", { save_id: data.save_id });
    expect(undone.data.files).toEqual(["people/dana.md"]);
    expect(gh.files.get("people/dana.md")).toBe(DANA);
  });

  it("an undo finds its record", async () => {
    const { gh, call } = setup();
    const { data } = await call("memory_save_session", { facts: [FACT] });
    gh.committed = lost["the connection closes"]!;
    expect((await call("memory_undo", { save_id: data.save_id })).data.undid).toBe(data.save_id);
    expect(gh.files.get("people/dana.md")).toBe(DANA);
  });

  it("names the save_id when it cannot tell", async () => {
    const { gh, ctx, call } = setup();
    const real = gh.fetch;
    let down = false;
    gh.committed = () => {
      down = true;
      throw new Error("socket closed");
    };
    const store = new GitHubStore({
      owner: "a", repo: "m", token: "SYNTH", apiBase: "https://x.test", sleep: async () => {},
      fetch: (async (u: string, i?: RequestInit) => {
        if (down) throw new Error("socket closed");
        return real(u, i);
      }) as typeof fetch,
    });
    ctx.store = store;
    const err = (await call("memory_save_session", { facts: [FACT] }).catch((e: unknown) => e)) as { hint: string; details: { save_id: string } };
    expect(gh.files.has(recordPath(err.details.save_id))).toBe(true);
    expect(err.hint).toContain(err.details.save_id);
  });
});

describe("other stores", () => {
  it("a folder on disk reports links, binary files and bad text", async () => {
    const root = await mkdtemp(join(tmpdir(), "unread-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "people"));
    await writeFile(join(root, "people/dana.md"), Buffer.from([0x2d, 0xe9, 0x0a]));
    await writeFile(join(root, "people/tom.md"), Buffer.from("a\0b"));
    await symlink(join(root, "people/tom.md"), join(root, "people/ana.md"));
    await writeFile(join(root, "people/photo.png"), Buffer.from("a\0b"));
    const store = new FsStore({ root });
    const snap = await store.snapshot();
    expect(snap.files).toEqual([]);
    expect(snap.unread?.map((u) => u.path)).toEqual(["people/ana.md", "people/dana.md", "people/tom.md"]);
    await expect(store.get("people/dana.md")).rejects.toThrow(/could not be read/);
    await expect(store.commitMany([{ path: "people/dana.md", content: "x", create: true }], snap.head, { tool: "memory_save_session", actor: { client: "c", user: "u" } }, "s")).rejects.toThrow();
    expect(await readFile(join(root, "people/dana.md"))).toEqual(Buffer.from([0x2d, 0xe9, 0x0a]));
  });

  it("a new file never replaces one that is there", async () => {
    const store = new InMemoryStore();
    await store.seed({ "people/dana.md": DANA });
    const { head } = await store.snapshot();
    await expect(store.commitMany([{ path: "people/dana.md", content: "x", create: true }], head, { tool: "memory_save_session", actor: { client: "c", user: "u" } }, "s")).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
  });

  it("a broken list of settled lines is an error, not an empty list", () => {
    expect(parseKeep(undefined)).toEqual([]);
    expect(() => parseKeep('["people/tom.md#a"')).toThrow(/not a JSON list/);
  });
});
