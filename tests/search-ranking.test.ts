import { describe, expect, it } from "vitest";
import { searchSnapshot, SNIPPET_CHARS, snippetAround, tokenise } from "../src/core/search.ts";
import type { Snapshot } from "../src/core/types.ts";

const now = new Date("2026-12-05T00:00:00Z");

function snap(files: Record<string, string>): Snapshot {
  return { head: "h", files: Object.entries(files).map(([path, content], i) => ({ path, content, version: `v${i}` })) };
}

const fm = (name: string) => `---\nname: ${name}\ndescription: Notes about ${name}.\nupdated: 2026-12-01\n---\n`;
const fact = (text: string, at: string) => `- [stated] ${text} <!-- by:claude-personal at:${at} -->`;

// 3 lines with the phrase "Entrepreneur First", 10 lines with only "first", plus filler lines.
const PHRASE_LINES = [
  fact("Applying to Entrepreneur First London for the April cohort.", "2026-10-02"),
  fact("Had a call with an Entrepreneur First partner about the application.", "2026-12-04"),
  fact("Entrepreneur First interview is booked for next month.", "2026-11-15"),
];
const FIRST_ONLY = Array.from({ length: 10 }, (_, i) =>
  fact(`First ${["day", "draft", "round", "beta user", "invoice", "pitch", "hire", "sale", "review", "launch"][i]} happened this week.`, `2026-11-${String(10 + i).padStart(2, "0")}`),
);
const FILLER = Array.from({ length: 10 }, (_, i) => fact(`Filler note number ${i} about sleep tracking.`, "2026-09-01"));

const EF_SNAP = snap({
  "areas/career.md": `${fm("career")}${PHRASE_LINES.join("\n")}\n`,
  "areas/snoozly.md": `${fm("snoozly")}${FIRST_ONLY.join("\n")}\n${FILLER.join("\n")}\n`,
});

describe("searchSnapshot ranking", () => {
  it('returns only the 3 "Entrepreneur First" lines, newest first', () => {
    const r = searchSnapshot(EF_SNAP, "Entrepreneur First", { now, limit: 20 });
    expect(r.map((x) => x.at)).toEqual(["2026-12-04", "2026-11-15", "2026-10-02"]);
    expect(r.every((x) => x.text.includes("Entrepreneur First"))).toBe(true);
  });

  it("does not pad up to the limit", () => {
    expect(searchSnapshot(EF_SNAP, "Entrepreneur First", { now, limit: 50 })).toHaveLength(3);
  });

  it("ranks rare-word lines above common-word-only lines", () => {
    const s = snap({
      "topics/a.md": `${fm("a")}${[
        ...FIRST_ONLY,
        fact("Pricing page draft is ready.", "2026-11-01"),
        fact("Pricing experiment ends Friday.", "2026-11-02"),
      ].join("\n")}\n`,
    });
    const r = searchSnapshot(s, "pricing first", { now, limit: 20 });
    const firstCommon = r.findIndex((x) => !/pricing/i.test(x.text));
    const lastRare = r.map((x) => /pricing/i.test(x.text)).lastIndexOf(true);
    expect(lastRare).toBeGreaterThanOrEqual(1);
    expect(firstCommon === -1 || firstCommon > lastRare).toBe(true);
  });

  it("puts an exact phrase line above a line with both words apart", () => {
    const s = snap({
      "topics/a.md": `${fm("a")}${[
        fact("Sleep tracking is the core loop, and the first feature built.", "2026-12-01"),
        fact("The first sleep score shipped in March.", "2026-01-01"),
        ...FILLER,
      ].join("\n")}\n`,
    });
    const r = searchSnapshot(s, "first sleep", { now, limit: 5 });
    expect(r[0]!.text).toContain("first sleep score");
  });

  it("keeps the old behaviour for single-token queries: every line with the token", () => {
    const r = searchSnapshot(EF_SNAP, "first", { now, limit: 100 });
    expect(r).toHaveLength(13);
  });

  it("matches on the file name for one token and the line for another", () => {
    const s = snap({
      "areas/snoozly.md": `${fm("snoozly")}${[fact("Pricing starts at four pounds.", "2026-11-01"), ...FILLER].join("\n")}\n`,
      "topics/b.md": `${fm("b")}${fact("Pricing for the cookbook is unknown.", "2026-11-01")}\n`,
    });
    const r = searchSnapshot(s, "snoozly pricing", { now, limit: 5 });
    expect(r[0]!.path).toBe("areas/snoozly.md");
  });
});

describe("snippets", () => {
  const long = `${"Background detail about an unrelated topic. ".repeat(20)}The key fact: Entrepreneur First interview booked. ${"More trailing detail here. ".repeat(20)}`;

  it("cuts long lines to a window around the match with ellipses", () => {
    const s = snippetAround(long, "Entrepreneur First", tokenise("Entrepreneur First"));
    expect(s.length).toBeLessThanOrEqual(SNIPPET_CHARS);
    expect(s).toContain("Entrepreneur First");
    expect(s.startsWith("…")).toBe(true);
    expect(s.endsWith("…")).toBe(true);
  });

  it("returns short lines whole", () => {
    expect(snippetAround("Short line about first things.", "first", ["first"])).toBe("Short line about first things.");
  });

  it("applies to search results", () => {
    const s = snap({ "areas/career.md": `${fm("career")}${fact(long, "2026-12-01")}\n` });
    const [r] = searchSnapshot(s, "Entrepreneur First", { now });
    expect(r!.text.length).toBeLessThanOrEqual(SNIPPET_CHARS);
    expect(r!.text).toContain("Entrepreneur First");
  });

  it("windows on a stemmed token when the phrase is absent", () => {
    const text = `${"x ".repeat(200)}meetings with Alex ${"y ".repeat(200)}`;
    const s = snippetAround(text, "meeting", tokenise("meeting"));
    expect(s).toContain("meetings");
    expect(s.length).toBeLessThanOrEqual(SNIPPET_CHARS);
  });
});

describe("aliases as synonyms", () => {
  const hub = `---\nname: Entrepreneur First\ndescription: The accelerator I am applying to.\naliases: [EF]\nupdated: 2026-12-01\n---\n${fact("Hub for Entrepreneur First notes.", "2026-12-01")}\n`;
  const efLines = [
    fact("EF interview is on Tuesday.", "2026-12-03"),
    fact("Spoke to an EF alum about the cohort.", "2026-11-20"),
  ];
  const s = snap({
    "areas/entrepreneur-first.md": hub,
    "areas/career.md": `${fm("career")}${[...PHRASE_LINES, ...efLines].join("\n")}\n`,
    "areas/snoozly.md": `${fm("snoozly")}${[...FIRST_ONLY, fact("Chef notes: left the stock overnight.", "2026-11-01")].join("\n")}\n`,
  });

  it('finds "EF" lines when searching "Entrepreneur First", with exact-phrase lines first', () => {
    const r = searchSnapshot(s, "Entrepreneur First", { now, limit: 20 });
    const texts = r.map((x) => x.text);
    expect(texts.filter((t) => /\bEF\b/.test(t))).toHaveLength(2);
    expect(texts.some((t) => /^First (day|draft|round)/.test(t))).toBe(false);
    const lastPhrase = texts.map((t) => t.includes("Entrepreneur First")).lastIndexOf(true);
    const firstAliasOnly = texts.findIndex((t) => !t.includes("Entrepreneur First"));
    expect(firstAliasOnly).toBeGreaterThan(lastPhrase);
  });

  it('finds "Entrepreneur First" lines when searching "EF"', () => {
    const r = searchSnapshot(s, "EF", { now, limit: 20 });
    expect(r.filter((x) => x.text.includes("Entrepreneur First")).length).toBeGreaterThanOrEqual(3);
    expect(r.filter((x) => /\bEF\b/.test(x.text))).toHaveLength(2);
  });

  it("matches whole words only, so 'chef' does not match EF", () => {
    expect(searchSnapshot(s, "EF", { now, limit: 50 }).some((x) => x.text.includes("Chef"))).toBe(false);
  });

  it("combines an alias with other words", () => {
    const r = searchSnapshot(s, "EF interview", { now, limit: 5 });
    expect(r[0]!.text).toMatch(/interview/i);
    expect(r.every((x) => /interview/i.test(x.text) || /entrepreneur first|\bEF\b/i.test(x.text))).toBe(true);
  });

  it("changes nothing when no file defines the alias", () => {
    const r = searchSnapshot(EF_SNAP, "EF", { now, limit: 20 });
    expect(r).toHaveLength(0);
  });

  it("centres the snippet on the alias when the phrase is absent", () => {
    const long = `${"Context about other things. ".repeat(15)}Then the EF partner call went well. ${"Trailing words. ".repeat(15)}`;
    const t = snap({ "areas/entrepreneur-first.md": hub, "areas/x.md": `${fm("x")}${fact(long, "2026-12-01")}\n` });
    const [r] = searchSnapshot(t, "Entrepreneur First", { now }).filter((x) => x.path === "areas/x.md");
    expect(r!.text).toContain("EF partner");
    expect(r!.text.length).toBeLessThanOrEqual(SNIPPET_CHARS);
  });
});
