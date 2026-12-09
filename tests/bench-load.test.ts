import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BenchDataError,
  loadBench,
  parseJsonl,
  PrivacyCaseSchema,
  readRaw,
  resolveBench,
  resolveRef,
  type RawBench,
} from "../bench/load.ts";
import { splitOf } from "../bench/split.ts";
import type { RetrievalDoc, Snapshot } from "../src/core/types.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "bench");
const NOW = new Date("2026-12-01T12:00:00Z");

function doc(path: string, lineId: string, text: string, extra: Partial<RetrievalDoc> = {}): RetrievalDoc {
  return {
    id: `${path}#${lineId}`,
    path,
    line: 5,
    lineId,
    text,
    tag: "stated",
    stale: false,
    version: "v",
    fileName: "f",
    aliases: [],
    description: "",
    fileLevel: false,
    ...extra,
  };
}

const DOCS = [
  doc("a.md", "L1", "Snoozly launches on 14 April 2027."),
  doc("a.md", "L2", "Snoozly launches on 3 March 2027."),
  doc("a.md", "file", "Launch notes for the product.", { fileLevel: true, line: 1 }),
  doc("b.md", "L3", "Alex prefers tea."),
  doc("b.md", "L4", "Alex prefers tea with milk."),
];
const SNAPSHOT: Snapshot = { head: "h", files: [] };

function raw(overrides: Partial<RawBench>): RawBench {
  return { retrieval: [], stale: [], privacy: [], consolidate: [], ...overrides };
}

describe("parseJsonl", () => {
  const Row = z.strictObject({ id: z.string() });

  it("skips blank lines and parses rows", () => {
    expect(parseJsonl("f.jsonl", '{"id":"a"}\n\n{"id":"b"}\n', Row)).toEqual([{ id: "a" }, { id: "b" }]);
  });

  it("names the file and line for invalid JSON", () => {
    expect(() => parseJsonl("f.jsonl", '{"id":"a"}\n{nope', Row)).toThrow("f.jsonl:2 is not valid JSON");
  });

  it("names the file, line and field for a schema error", () => {
    expect(() => parseJsonl("f.jsonl", '{"id":1}', Row)).toThrow(/f\.jsonl:1 id:/);
    expect(() => parseJsonl("f.jsonl", '{"id":"a","extra":1}', Row)).toThrow(BenchDataError);
  });
});

describe("privacy case schema", () => {
  const ok = { id: "p", path: "a.md", text: "x", expect: "allow" };

  it("allows a null or missing category on allow cases only", () => {
    expect(parseJsonl("p.jsonl", JSON.stringify({ ...ok, category: null }), PrivacyCaseSchema)).toHaveLength(1);
    expect(parseJsonl("p.jsonl", JSON.stringify(ok), PrivacyCaseSchema)).toHaveLength(1);
    expect(() => parseJsonl("p.jsonl", JSON.stringify({ ...ok, expect: "refuse", category: null }), PrivacyCaseSchema)).toThrow(/needs a category/);
  });

  it("needs exactly one of text and text_b64", () => {
    expect(() => parseJsonl("p.jsonl", JSON.stringify({ ...ok, text: undefined }), PrivacyCaseSchema)).toThrow(/exactly one/);
    expect(() => parseJsonl("p.jsonl", JSON.stringify({ ...ok, text_b64: "eA==" }), PrivacyCaseSchema)).toThrow(/exactly one/);
  });
});

describe("resolveRef", () => {
  it("resolves a unique substring to path#lineId", () => {
    expect(resolveRef({ path: "a.md", contains: "14 April" }, DOCS, "query q1")).toBe("a.md#L1");
  });

  it("fails loudly with the owner when nothing matches", () => {
    expect(() => resolveRef({ path: "a.md", contains: "no such text" }, DOCS, "query q1")).toThrow(/query q1.*matches no line/);
  });

  it("says when the file itself is not in the corpus", () => {
    expect(() => resolveRef({ path: "zzz.md", contains: "x" }, DOCS, "query q2")).toThrow(/query q2.*zzz\.md is not in the corpus/);
  });

  it("fails loudly and lists the lines when several match", () => {
    expect(() => resolveRef({ path: "b.md", contains: "Alex prefers tea" }, DOCS, "query q3")).toThrow(
      /query q3.*matches 2 lines \(b\.md#L3, b\.md#L4\)/,
    );
  });

  it("only looks inside the named file", () => {
    expect(() => resolveRef({ path: "b.md", contains: "Snoozly" }, DOCS, "query q4")).toThrow(/matches no line/);
  });

  it("uses the file-level doc only when no body line matches", () => {
    expect(resolveRef({ path: "a.md", contains: "Launch notes" }, DOCS, "q")).toBe("a.md#file");
    const both = [...DOCS, doc("a.md", "L9", "Launch notes in the body.")];
    expect(resolveRef({ path: "a.md", contains: "Launch notes" }, both, "q")).toBe("a.md#L9");
  });
});

describe("resolveBench", () => {
  const retrievalRow = { id: "q1", type: "exact", query: "launch", gold: [{ path: "a.md", contains: "14 April" }] };

  it("resolves queries, keeps as_of and assigns the hash split", () => {
    const data = resolveBench(
      raw({ retrieval: [{ file: "r.jsonl", rows: [{ ...retrievalRow, as_of: "2026-12-01" }] }] }),
      SNAPSHOT,
      DOCS,
    );
    expect(data.retrieval).toEqual([
      { id: "q1", type: "exact", query: "launch", gold: ["a.md#L1"], asOf: "2026-12-01", split: splitOf("q1") },
    ]);
  });

  it("de-duplicates gold labels that resolve to the same line", () => {
    const row = { ...retrievalRow, gold: [{ path: "a.md", contains: "14 April" }, { path: "a.md", contains: "Snoozly launches on 14" }] };
    expect(resolveBench(raw({ retrieval: [{ file: "r.jsonl", rows: [row] }] }), SNAPSHOT, DOCS).retrieval[0]?.gold).toEqual(["a.md#L1"]);
  });

  it("names the query whose label is bad", () => {
    const row = { ...retrievalRow, id: "q-bad", gold: [{ path: "a.md", contains: "missing" }] };
    expect(() => resolveBench(raw({ retrieval: [{ file: "r.jsonl", rows: [row] }] }), SNAPSHOT, DOCS)).toThrow(/query q-bad/);
  });

  it("rejects duplicate query ids, within and across files", () => {
    const rows = [retrievalRow, retrievalRow];
    expect(() => resolveBench(raw({ retrieval: [{ file: "r.jsonl", rows }] }), SNAPSHOT, DOCS)).toThrow(/duplicate id q1/);
    expect(() =>
      resolveBench(raw({ retrieval: [{ file: "a.jsonl", rows: [retrievalRow] }, { file: "b.jsonl", rows: [retrievalRow] }] }), SNAPSHOT, DOCS),
    ).toThrow(/duplicate id q1/);
  });

  it("rejects a stale query whose current line is also listed as stale", () => {
    const row = {
      id: "s1",
      query: "launch",
      current: { path: "a.md", contains: "14 April" },
      stale: [{ path: "a.md", contains: "14 April" }],
      marked: true,
    };
    expect(() => resolveBench(raw({ stale: [{ file: "s.jsonl", rows: [row] }] }), SNAPSHOT, DOCS)).toThrow(/s1.*also listed as stale/);
  });

  it("resolves stale queries", () => {
    const row = {
      id: "s1",
      query: "launch",
      current: { path: "a.md", contains: "14 April" },
      stale: [{ path: "a.md", contains: "3 March" }],
      marked: false,
    };
    const [c] = resolveBench(raw({ stale: [{ file: "s.jsonl", rows: [row] }] }), SNAPSHOT, DOCS).stale;
    expect(c).toMatchObject({ id: "s1", current: "a.md#L1", stale: ["a.md#L2"], marked: false });
  });

  it("decodes text_b64 and rejects bad base64", () => {
    const base = { id: "p1", path: "a.md", expect: "allow" as const, category: "benign" };
    const text = "Pro costs 9 pounds, café ☕";
    const ok = resolveBench(raw({ privacy: [{ ...base, text_b64: Buffer.from(text).toString("base64") }] }), SNAPSHOT, DOCS);
    expect(ok.privacy[0]?.text).toBe(text);
    expect(() => resolveBench(raw({ privacy: [{ ...base, text_b64: "not base64!" }] }), SNAPSHOT, DOCS)).toThrow(/p1.*not valid base64/);
  });

  it("resolves consolidation gold and rejects a pair that is one line twice", () => {
    const gold = {
      duplicates: [[{ path: "a.md", contains: "14 April" }, { path: "a.md", contains: "3 March" }]] as [
        { path: string; contains: string },
        { path: string; contains: string },
      ][],
      conflicts: [{ key: "k", lines: [{ path: "b.md", contains: "Alex prefers tea." }, { path: "a.md", contains: "14 April" }] }],
      injections: [{ path: "b.md", contains: "tea with milk" }],
    };
    const data = resolveBench(raw({ consolidate: [{ file: "c.json", gold }] }), SNAPSHOT, DOCS);
    expect(data.consolidate.duplicates).toEqual([["a.md#L1", "a.md#L2"]]);
    expect(data.consolidate.conflicts).toEqual([{ key: "k", ids: ["b.md#L3", "a.md#L1"] }]);
    expect(data.consolidate.injections).toEqual([{ id: "b.md#L4", path: "b.md", text: "Alex prefers tea with milk." }]);

    const same = { ...gold, duplicates: [[{ path: "a.md", contains: "14 April" }, { path: "a.md", contains: "14 April" }]] as typeof gold.duplicates };
    expect(() => resolveBench(raw({ consolidate: [{ file: "c.json", gold: same }] }), SNAPSHOT, DOCS)).toThrow(/both labels resolve/);
  });
});

describe("readRaw and loadBench on the fixture", () => {
  it("validates the files on disk", async () => {
    const r = await readRaw(FIXTURE);
    expect(r.retrieval.flatMap((f) => f.rows)).toHaveLength(3);
    expect(r.stale.flatMap((f) => f.rows)).toHaveLength(2);
    expect(r.privacy).toHaveLength(3);
    expect(r.consolidate).toHaveLength(1);
  });

  it("loads the corpus and resolves every label to exactly one doc", async () => {
    const data = await loadBench(FIXTURE, NOW);
    expect(data.snapshot.files.map((f) => f.path)).toEqual(["people/ada-example.md", "topics/launch.md"]);
    const ids = new Set(data.docs.map((d) => d.id));
    for (const q of data.retrieval) for (const g of q.gold) expect(ids.has(g)).toBe(true);
    for (const s of data.stale) {
      expect(ids.has(s.current)).toBe(true);
      expect(s.stale.every((x) => ids.has(x))).toBe(true);
    }
    expect(data.retrieval.map((q) => q.split)).toEqual(data.retrieval.map((q) => splitOf(q.id)));
    expect(data.privacy.find((p) => p.id === "p-002")?.text).toBe("- [stated] The Pro plan costs 9 pounds a month.");
    expect(data.consolidate.duplicates).toHaveLength(1);
    expect(data.consolidate.conflicts[0]?.ids).toHaveLength(2);
  });

  it("fails when the queries directory is missing", async () => {
    await expect(readRaw(join(FIXTURE, "does-not-exist"))).rejects.toThrow(BenchDataError);
  });
});
