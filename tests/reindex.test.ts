import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runReindex } from "../src/cli/reindex.ts";
import { attachLocalRetrieval } from "../src/cli/stdio.ts";
import { FileEmbeddingCache, defaultCacheDir } from "../src/store/index/local.ts";
import { snapshotFromDir } from "../src/cli/brief.ts";
import { InMemoryStore } from "../src/store/memory.ts";
import type { ToolContext } from "../src/core/types.ts";
import { FakeEmbedder } from "./index-fakes.ts";

const REPO = fileURLToPath(new URL("./fixtures/memory-repo", import.meta.url));

let tmp: string;
let clone: string;
let cache: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "commonplace-reindex-"));
  clone = join(tmp, "clone");
  cache = join(tmp, "cache");
  await cp(REPO, clone, { recursive: true });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tmp, { recursive: true, force: true });
});

function makeIo() {
  const out: string[] = [];
  const err: string[] = [];
  let t = 0;
  return { io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s), now: () => new Date(Date.UTC(2026, 11, 9) + (t += 1500)) }, out: () => out.join(""), err: () => err.join("") };
}

describe("runReindex", () => {
  it("embeds a clone, says what it did in plain words, and writes the cache; a second run reuses everything", async () => {
    const first = makeIo();
    const embedder = new FakeEmbedder();
    expect(await runReindex(["--dir", clone, "--cache", cache], first.io, { embedder })).toBe(0);
    const embedded = embedder.embeddedTexts.length;
    expect(embedded).toBeGreaterThan(3);
    expect(first.out()).toBe(`Embedded ${embedded} new or changed lines, reused 0, removed 0 (3.0 s). Cache: ${cache}\n`);
    expect((await FileEmbeddingCache.open(cache)).size).toBe(embedded);

    const second = makeIo();
    const again = new FakeEmbedder();
    expect(await runReindex(["--dir", clone, "--cache", cache], second.io, { embedder: again })).toBe(0);
    expect(again.calls).toEqual([]);
    expect(second.out()).toBe(`Index is up to date: ${embedded} lines, nothing new to embed (3.0 s). Cache: ${cache}\n`);
  });

  it("re-embeds only a changed line and prunes cache entries for text that is gone", async () => {
    await runReindex(["--dir", clone, "--cache", cache], makeIo().io, { embedder: new FakeEmbedder() });
    const before = (await FileEmbeddingCache.open(cache)).size;
    await writeFile(
      join(clone, "areas", "website.md"),
      "---\nname: website\ndescription: Snoozly website.\naliases: []\nsources: [claude-code]\nupdated: 2026-12-02\n---\n- [stated] The site is now built with Astro. <!-- by:claude-code at:2026-12-02 -->\n",
    );
    const embedder = new FakeEmbedder();
    const io = makeIo();
    expect(await runReindex(["--dir", clone, "--cache", cache], io.io, { embedder })).toBe(0);
    expect(io.out()).toMatch(/^Embedded \d+ new or changed lines?, reused \d+, removed [1-9]\d* \(3\.0 s\)\./);
    expect(embedder.embeddedTexts.some((t) => t.includes("Astro"))).toBe(true);
    expect(embedder.embeddedTexts.length).toBeLessThan(before / 2);
    expect(embedder.embeddedTexts.join("\n")).not.toContain("Cloudflare Pages");
    const after = await FileEmbeddingCache.open(cache);
    expect(after.size).toBeGreaterThan(0);
    expect(after.size).toBeLessThanOrEqual(before);
  });

  it("--check fails when anything needs embedding, without embedding or writing, and passes on a full cache", async () => {
    const empty = makeIo();
    const embedder = new FakeEmbedder();
    expect(await runReindex(["--dir", clone, "--cache", cache, "--check"], empty.io, { embedder })).toBe(1);
    expect(embedder.calls).toEqual([]);
    expect(empty.err()).toMatch(new RegExp(`^\\d+ lines of \\d+ not embedded yet \\(cache: ${cache}\\)\\. Run "mcp-commonplace reindex --dir ${clone} --cache ${cache}" to embed them\\.\\n$`));
    expect(empty.out()).toBe("");
    expect((await FileEmbeddingCache.open(cache)).size).toBe(0);

    await runReindex(["--dir", clone, "--cache", cache], makeIo().io, { embedder: new FakeEmbedder() });
    const full = makeIo();
    expect(await runReindex(["--dir", clone, "--cache", cache, "--check"], full.io, { embedder })).toBe(0);
    expect(full.out()).toMatch(/^Index is complete: all \d+ lines are already embedded/);
  });

  it("uses singular wording for one changed line", async () => {
    await runReindex(["--dir", clone, "--cache", cache], makeIo().io, { embedder: new FakeEmbedder() });
    const file = join(clone, "areas", "website.md");
    await writeFile(file, (await readFile(file, "utf8")).replace("Cloudflare Pages", "Cloudflare Workers"));
    const io = makeIo();
    expect(await runReindex(["--dir", clone, "--cache", cache], io.io, { embedder: new FakeEmbedder() })).toBe(0);
    expect(io.out()).toMatch(/^Embedded 1 new or changed line, reused \d+, removed 1 \(3\.0 s\)\. Cache: /);
  });

  it("defaults to the same cache folder as stdio, so stdio then has nothing to embed", async () => {
    const shared = join(tmp, "user-cache");
    vi.stubEnv("MCP_COMMONPLACE_CACHE", shared);
    expect(defaultCacheDir()).toBe(shared);
    const io = makeIo();
    expect(await runReindex(["--dir", clone], io.io, { embedder: new FakeEmbedder() })).toBe(0);
    expect(io.out()).toContain(`Cache: ${shared}`);
    expect((await stat(shared)).mode & 0o777).toBe(0o700);

    const store = new InMemoryStore();
    await store.seed(Object.fromEntries((await snapshotFromDir(clone)).files.map((f) => [f.path, f.content])));
    const ctx: ToolContext = { store, actor: { client: "t", user: "u" }, now: () => new Date("2026-12-09T00:00:00Z") };
    const embedder = new FakeEmbedder();
    await attachLocalRetrieval(ctx, store, { cacheDir: defaultCacheDir(), embedder, log: () => {} });
    expect(embedder.embeddedTexts).toEqual(["warm up"]);
    expect(ctx.retrieval?.index).toBeDefined();
  });

  it("returns 2 with usage for missing or unknown arguments", async () => {
    const a = makeIo();
    expect(await runReindex([], a.io)).toBe(2);
    expect(a.err()).toContain("needs --dir");
    const b = makeIo();
    expect(await runReindex(["--dir", clone, "--nope"], b.io)).toBe(2);
    expect(b.err()).toContain("usage:");
  });

  it("fails loudly on a missing directory", async () => {
    await expect(runReindex(["--dir", join(tmp, "missing")], makeIo().io, { embedder: new FakeEmbedder() })).rejects.toThrow();
  });
});

describe("attachLocalRetrieval (stdio)", () => {
  async function setup() {
    const store = new InMemoryStore();
    await store.seed({ "areas/snoozly.md": "---\nname: snoozly\ndescription: Sleep app.\naliases: []\nsources: [t]\nupdated: 2026-12-01\n---\n- [stated] Launch is in March. <!-- by:t at:2026-12-01 -->\n" });
    const ctx: ToolContext = { store, actor: { client: "t", user: "u" }, now: () => new Date("2026-12-09T00:00:00Z") };
    return { store, ctx };
  }

  it("attaches embedder, index and onWrite once built, and saves the cache", async () => {
    const { store, ctx } = await setup();
    const log: string[] = [];
    const embedder = new FakeEmbedder();
    await attachLocalRetrieval(ctx, store, { cacheDir: cache, embedder, log: (l) => void log.push(l) });
    expect(log).toEqual([]);
    expect(ctx.retrieval?.embedder).toBe(embedder);
    const [vector] = await embedder.embed(["launch march"], "query");
    const hits = await ctx.retrieval!.index!.query(vector!, 3);
    expect(hits[0]!.docId).toContain("areas/snoozly.md#");
    expect((await FileEmbeddingCache.open(cache)).size).toBeGreaterThan(0);
    // The cache holds vectors of private memory text: owner-only folder and file.
    expect((await stat(cache)).mode & 0o777).toBe(0o700);
    expect((await stat(join(cache, "embeddings", "vectors.bin"))).mode & 0o777).toBe(0o600);

    await ctx.retrieval!.onWrite!({ path: "areas/snoozly.md", content: null, version: null });
    expect(await ctx.retrieval!.index!.query(vector!, 3)).toEqual([]);
  });

  it("falls back to lexical with one stderr line when the model cannot load", async () => {
    const { store, ctx } = await setup();
    const log: string[] = [];
    const broken = { model: "x", dimensions: 2, embed: async () => { throw new Error("cannot load model"); } };
    await attachLocalRetrieval(ctx, store, { cacheDir: cache, embedder: broken, log: (l) => void log.push(l) });
    expect(ctx.retrieval).toBeUndefined();
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("cannot load model");
    expect(log[0]!.endsWith("\n")).toBe(true);
  });
});
