// The held-out query scorer, on planted results whose score is known. All data here is made up for the test.
import { describe, expect, it } from "vitest";
import { estimateTokens, loadTree, memoryLines, placedPath, REPO_ROOT } from "../bench/v3/harness.ts";
import { readHits, scoreAll, scoreQuery, summarise, toMarkdown, type Hit, type Query } from "../bench/v3/score-queries.ts";

const query = (over: Partial<Query> = {}): Query => ({ id: "x1", split: "dev", type: "paraphrase", query: "q", gold: [], gold_mode: "any", stale: [], ...over });
const hit = (at: string, ...also: string[]): Hit => ({ at, shown: [at, ...also], named: [at, ...also] });
/** An entry that says where another line is, but not what it says. */
const pointer = (at: string, to: string): Hit => ({ at, shown: [at], named: [at, to] });
const filler = (n: number): Hit[] => Array.from({ length: n }, (_, i) => hit(`topics/other.md:${i + 1}`));

describe("scoreQuery", () => {
  it("gives a gold line at rank 1 full marks, at rank 5 a hit, and at rank 6 no recall", () => {
    const at = (rank: number) => scoreQuery(query(), ["a.md:9"], [], [...filler(rank - 1), hit("a.md:9")], 10);
    expect(at(1)).toMatchObject({ recall5: 1, rr: 1, shown5: true });
    expect(at(5)).toMatchObject({ recall5: 1, rr: 0.2, shown5: true });
    expect(at(6)).toMatchObject({ recall5: 0, rr: 1 / 6, shown5: false });
  });

  it("scores nothing found as 0", () => {
    expect(scoreQuery(query(), ["a.md:9"], [], filler(3), 10)).toMatchObject({ recall5: 0, rr: 0, shown5: false });
    expect(scoreQuery(query(), ["a.md:9"], [], [], 10)).toMatchObject({ recall5: 0, rr: 0 });
  });

  it("needs one line for any, and the share of all lines for all", () => {
    const hits = [hit("a.md:9"), ...filler(2)];
    expect(scoreQuery(query(), ["a.md:9", "b.md:9"], [], hits, 10).recall5).toBe(1);
    expect(scoreQuery(query({ gold_mode: "all", type: "multihop" }), ["a.md:9", "b.md:9"], [], hits, 10).recall5).toBe(0.5);
  });

  it("counts gold named only in a note as shown, not as recalled", () => {
    expect(scoreQuery(query(), ["a.md:9"], [], [hit("a.md:8", "a.md:9")], 10)).toMatchObject({ recall5: 0, rr: 0, shown5: true });
  });

  describe("unmarked-stale", () => {
    const stale = (hits: Hit[]) => scoreQuery(query({ type: "unmarked-stale" }), ["a.md:9"], ["a.md:8"], hits, 10).stale;
    it("tells an old line without a note from one with", () => {
      expect(stale([hit("a.md:8"), hit("a.md:9")])).toEqual({ inTop5: true, unmarkedInTop5: true, currentFirst: false });
      expect(stale([hit("a.md:8", "a.md:9")])).toEqual({ inTop5: true, unmarkedInTop5: false, currentFirst: false });
    });
    it("takes an old line folded under the new one as marked and second", () => {
      expect(stale([hit("a.md:9", "a.md:8")])).toEqual({ inTop5: true, unmarkedInTop5: false, currentFirst: true });
    });
    it("still counts an old line that also stands alone", () => {
      expect(stale([hit("a.md:9", "a.md:8"), hit("a.md:8")])?.unmarkedInTop5).toBe(true);
    });
    it("takes a note that only says where the other line is as a note, but not as showing its value", () => {
      expect(stale([pointer("a.md:8", "a.md:9")])).toEqual({ inTop5: true, unmarkedInTop5: false, currentFirst: false });
      expect(stale([pointer("a.md:9", "a.md:8")])).toEqual({ inTop5: false, unmarkedInTop5: false, currentFirst: true });
    });
    it("does not take a note about some other line as naming the newer one", () => {
      expect(stale([hit("a.md:8", "z.md:1")])?.unmarkedInTop5).toBe(true);
    });
    it("is not first when it was not found at all", () => {
      expect(stale(filler(5))).toEqual({ inTop5: false, unmarkedInTop5: false, currentFirst: false });
      expect(stale([...filler(5), hit("a.md:9"), hit("a.md:8")])).toEqual({ inTop5: false, unmarkedInTop5: false, currentFirst: true });
    });
  });
});

describe("readHits", () => {
  const data = { results: [{ path: "areas/a.md", line: 9 }, { path: "projects/p/topics/log.md", line: 12 }] };
  const words = new Map([["areas/a.md:9", "New."], ["areas/a.md:8", "Old."], ["areas/a.md:7", "Older."], ["projects/p/topics/log.md:12", "Other."]]);
  it("reads notes under an entry as part of it", () => {
    const text = "[memory] notice\n2 results:\n1. areas/a.md:9 [stated] New. id:L1\n   may be outdated, newer line: areas/a.md:9 | areas/a.md:8 [stated] Old.\n   similar line, older: areas/a.md:7\n2. projects/p/topics/log.md:12 Other.";
    expect(readHits({ text, data }, words)).toEqual([
      { at: "areas/a.md:9", shown: ["areas/a.md:9", "areas/a.md:8"], named: ["areas/a.md:9", "areas/a.md:8", "areas/a.md:7"] },
      { at: "projects/p/topics/log.md:12", shown: ["projects/p/topics/log.md:12"], named: ["projects/p/topics/log.md:12"] },
    ]);
  });
  it("refuses text and data that disagree, rather than scoring them", () => {
    expect(() => readHits({ text: "1. areas/a.md:9 New.", data }, words)).toThrow("shows 1 results and the data has 2");
    expect(() => readHits({ text: "1. areas/a.md:9 New.\n2. areas/b.md:1 Other.", data }, words)).toThrow("does not name");
  });
});

describe("summarise", () => {
  it("averages by split and type and counts the stale figures", () => {
    const good = scoreQuery(query({ type: "unmarked-stale" }), ["a.md:9"], ["a.md:8"], [hit("a.md:9")], 100);
    const bad = scoreQuery(query({ type: "unmarked-stale" }), ["a.md:9"], ["a.md:8"], [hit("a.md:8")], 300);
    const other = scoreQuery(query({ type: "keyword" }), ["a.md:9"], [], [hit("b.md:1"), hit("a.md:9")], 200);
    const s = summarise([good, bad, other]);
    expect(s).toMatchObject({ queries: 3, recall_at_5: 0.667, mrr: 0.5, tokens_per_query: { mean: 200, median: 200, max: 300 } });
    expect(s.by_type.keyword).toMatchObject({ queries: 1, recall_at_5: 1, mrr: 0.5 });
    expect(s.unmarked_stale).toEqual({ queries: 2, stale_in_top_5: 1, stale_in_top_5_without_note: 1, current_value_first: 1 });
  });
});

describe("against the real handler", () => {
  const front = "---\nname: x\ndescription: Read for the test.\naliases: []\nsources: [bench]\nupdated: 2026-12-01\n---\n";
  const world = [
    { path: "areas/kiosk.md", content: `${front}- [stated] The kiosk opens at nine. <!-- by:bench at:2026-11-01 -->\n- [stated] The kiosk sells marmalade. <!-- by:bench at:2026-11-02 -->\n` },
    { path: "topics/ferry.md", content: `${front}- [stated] The ferry was called Heron. <!-- by:bench at:2026-02-01 until:2026-06-01 -->\n` },
  ];

  it("finds a planted answer, misses an absent one, and sees closed lines only for temporal queries", async () => {
    const tree = await loadTree(REPO_ROOT);
    const queries = [
      query({ id: "right", query: "marmalade", gold: ["The kiosk sells marmalade."] }),
      query({ id: "wrong", query: "marmalade", gold: ["The kiosk opens at nine."], type: "keyword" }),
      query({ id: "closed", query: "ferry Heron", gold: ["The ferry was called Heron."], type: "alias" }),
      query({ id: "past", query: "ferry Heron", gold: ["The ferry was called Heron."], type: "temporal" }),
    ];
    const scores = await scoreAll(await tree.open(world, "2026-12-20"), queries, world, "keywords");
    expect(scores.map((s) => s.rr)).toEqual([1, expect.any(Number), 0, 1]);
    expect(scores[1]?.rr).toBeLessThan(1);
    expect(scores.every((s) => s.tokens > 0)).toBe(true);
    const session = await tree.open(world, "2026-12-20");
    await expect(scoreAll(session, [query({ gold: ["Not there."] })], world, "keywords")).rejects.toThrow("not in the world");
    await expect(scoreAll(session, queries, world, "hybrid")).rejects.toThrow(/degraded/);
  });

  it("refuses files the server cannot read, unless told to", async () => {
    const tree = await loadTree(REPO_ROOT);
    const files = [{ path: "projects/kiosk/log.md", content: front }];
    await expect(tree.open(files, "2026-12-20")).rejects.toThrow("cannot read projects/kiosk/log.md");
    await expect(tree.open(files, "2026-12-20", "keywords", true)).resolves.toBeDefined();
    expect(tree.unreadable([{ path: placedPath("projects/kiosk/log.md"), content: front }])).toEqual([]);
  });
});

describe("helpers", () => {
  it("moves only the project files the server does not accept", () => {
    expect(placedPath("projects/kiosk/log.md")).toBe("projects/kiosk/topics/log.md");
    for (const same of ["projects/kiosk/overview.md", "projects/kiosk/kiosk.md", "projects/kiosk/topics/log.md", "areas/kiosk.md", "profile.md"]) expect(placedPath(same)).toBe(same);
  });
  it("reads lines with their number, words and whether they are closed", () => {
    const content = "---\nname: x\n---\n## Terms\n- [stated] Open. <!-- by:b at:2026-01-01 -->\n- [observed] Shut. <!-- by:b at:2026-01-01 until:2026-02-01 -->\n";
    expect(memoryLines([{ path: "a.md", content }, { path: "evals/x.md", content }])).toMatchObject([
      { path: "a.md", line: 5, text: "Open.", closed: false },
      { path: "a.md", line: 6, text: "Shut.", closed: true },
    ]);
  });
  it("counts tokens as characters / 4, rounded up", () => {
    expect([estimateTokens(""), estimateTokens("abcd"), estimateTokens("abcde")]).toEqual([0, 1, 2]);
  });
  it("writes totals and no query text", () => {
    const s = summarise([scoreQuery(query({ query: "a secret question" }), ["a.md:9"], [], [hit("a.md:9")], 4)]);
    const md = toMarkdown({ commit: "abc1234", as_of: "2026-12-20", embedder: "none", modes: { keywords: { test: s } }, as_written: { lines: 2, readable_lines: 1, modes: {} } });
    expect(md).toContain("| **all** | 1 | 1.000 | 1.000 | 1.000 |");
    expect(md).toContain("1 of 2 lines");
    expect(md).not.toContain("secret");
  });
});
