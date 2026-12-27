import { describe, expect, it } from "vitest";
import { gitBlobSha, InMemoryStore } from "../src/store/memory.ts";

const info = { tool: "t", actor: { client: "test", user: "octocat" } };

describe("InMemoryStore", () => {
  it("matches git blob sha", async () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(await gitBlobSha("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });
  it("enforces create-only and version checks", async () => {
    const s = new InMemoryStore();
    const a = await s.put("topics/a.md", "x\n", null, info);
    await expect(s.put("topics/a.md", "y\n", null, info)).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    await expect(s.put("topics/a.md", "y\n", "stale", info)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await s.put("topics/a.md", "y\n", a.version, info);
    await expect(s.delete("topics/a.md", a.version, info)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    expect(s.commits).toHaveLength(2);
  });
  it("lets only one of two writers with the same version win, as GitHub does", async () => {
    const s = new InMemoryStore();
    const a = await s.put("topics/a.md", "x\n", null, info);
    const both = await Promise.allSettled(["y\n", "z\n"].map((text) => s.put("topics/a.md", text, a.version, info)));
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
  it("hides evals from snapshots unless asked", async () => {
    const s = new InMemoryStore();
    await s.seed({ "profile.md": "p\n", "evals/handbacks/2026-12.jsonl": "{}\n" });
    expect((await s.snapshot()).files.map((f) => f.path)).toEqual(["profile.md"]);
    expect((await s.snapshot({ includeEvals: true })).files).toHaveLength(2);
  });
});
