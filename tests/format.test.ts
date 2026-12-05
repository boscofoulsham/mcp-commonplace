import { describe, expect, it } from "vitest";
import {
  formatFactLine,
  normaliseNewFactLine,
  parseFactLine,
  parseMemoryFile,
  serialiseMemoryFile,
  validateBody,
} from "../src/core/format.ts";
import { LIMITS, MemoryError } from "../src/core/types.ts";

const SAMPLE = `---
name: snoozly
description: "Sleep tracking app: read for product questions."
aliases: [Snoozly app, Dozer]
sources: [claude-personal]
updated: 2026-12-01
review_after: 2027-03-01
owner: Alex Example
tags:
  - sleep
  - apps
---
- [stated] Built with Expo and Supabase. <!-- by:claude-personal at:2026-12-01 -->
- [inferred] Prefers affiliate revenue before subscriptions. <!-- by:claude-work at:2026-11-20 -->

## History
- [stated] Previously named [[Dozer]] (renamed Sept 2026).
`;

describe("parseMemoryFile", () => {
  it("parses frontmatter, unknown keys and facts with line numbers and sections", () => {
    const p = parseMemoryFile(SAMPLE);
    expect(p.frontmatter).toMatchObject({
      name: "snoozly",
      description: "Sleep tracking app: read for product questions.",
      aliases: ["Snoozly app", "Dozer"],
      sources: ["claude-personal"],
      updated: "2026-12-01",
      review_after: "2027-03-01",
    });
    expect(p.frontmatter.extra).toEqual({ owner: "Alex Example", tags: ["sleep", "apps"] });
    expect(p.facts).toHaveLength(3);
    expect(p.facts[0]).toMatchObject({ line: 13, tag: "stated", text: "Built with Expo and Supabase.", by: "claude-personal", at: "2026-12-01" });
    expect(p.facts[0]?.section).toBeUndefined();
    expect(p.facts[2]).toMatchObject({ line: 17, section: "History", text: "Previously named [[Dozer]] (renamed Sept 2026)." });
  });

  it("round-trips, preserving unknown keys and sections", () => {
    const p = parseMemoryFile(SAMPLE);
    const out = serialiseMemoryFile(p.frontmatter, p.body);
    const again = parseMemoryFile(out);
    expect(again.frontmatter).toEqual(p.frontmatter);
    expect(again.facts.map((f) => [f.text, f.section])).toEqual(p.facts.map((f) => [f.text, f.section]));
    expect(serialiseMemoryFile(again.frontmatter, again.body)).toBe(out);
    expect(out).toContain("aliases: [Snoozly app, Dozer]");
    expect(out).toContain("tags: [sleep, apps]");
    expect(out.endsWith("\n")).toBe(true);
    expect(out.endsWith("\n\n")).toBe(false);
  });

  it("is tolerant of missing frontmatter", () => {
    const p = parseMemoryFile("- [stated] Alex Example likes tea.\n");
    expect(p.frontmatter).toEqual({ name: "", description: "", aliases: [], sources: [], extra: {} });
    expect(p.facts[0]).toMatchObject({ line: 1, tag: "stated", text: "Alex Example likes tea." });
  });

  it("is tolerant of broken YAML unless strict", () => {
    const text = "---\nname: [unclosed\n---\n- [stated] x\n";
    expect(parseMemoryFile(text).frontmatter.name).toBe("");
    expect(() => parseMemoryFile(text, { strict: true })).toThrow(MemoryError);
  });

  it("handles quoted values and scalar lists", () => {
    const p = parseMemoryFile("---\nname: 'alex-example'\ndescription: \"Read for: anything about Alex\"\naliases: Alex\n---\n");
    expect(p.frontmatter.name).toBe("alex-example");
    expect(p.frontmatter.description).toBe("Read for: anything about Alex");
    expect(p.frontmatter.aliases).toEqual(["Alex"]);
  });

  it("accepts lines without bullets, untagged bullets, wikilinks and skips paragraphs and code", () => {
    const body = [
      "Intro paragraph about [[Snoozly]].",
      "[stated] No bullet here. <!-- by:grok at:2026-10-01 -->",
      "- Untagged bullet",
      "* [observed] Star bullet",
      "[[Alex Example]] is a paragraph link",
      "```",
      "- [stated] inside code",
      "```",
      "### Notes",
      "  - [Inferred] Nested and capitalised",
    ].join("\n");
    const p = parseMemoryFile(body);
    expect(p.facts.map((f) => [f.line, f.tag, f.text, f.section ?? null])).toEqual([
      [2, "stated", "No bullet here.", null],
      [3, null, "Untagged bullet", null],
      [4, "observed", "Star bullet", null],
      [10, "inferred", "Nested and capitalised", "Notes"],
    ]);
    expect(p.facts[0]?.by).toBe("grok");
  });

  it("handles CRLF files", () => {
    const p = parseMemoryFile("---\r\nname: x\r\n---\r\n- [stated] a\r\n");
    expect(p.frontmatter.name).toBe("x");
    expect(p.facts[0]).toMatchObject({ text: "a", line: 4 });
  });
});

describe("parseFactLine", () => {
  it("returns null for headings, blanks and plain text", () => {
    expect(parseFactLine("", 1)).toBeNull();
    expect(parseFactLine("Just text", 1)).toBeNull();
    expect(parseFactLine("- ", 1)).toBeNull();
  });
  it("keeps unknown tags as text", () => {
    expect(parseFactLine("- [maybe] x", 3)).toMatchObject({ tag: null, text: "[maybe] x", line: 3 });
  });
  it("keeps non-metadata comments in the text", () => {
    expect(parseFactLine("- [stated] a <!-- note -->", 1)?.text).toBe("a <!-- note -->");
  });
});

describe("serialiseMemoryFile", () => {
  it("uses stable key order and flow lists", () => {
    const out = serialiseMemoryFile(
      { name: "x", description: "d", aliases: [], sources: ["a", "b"], updated: "2026-12-05", extra: { zeta: 1 }, review_after: "2027-01-01" },
      "\n\n- [stated] y\n\n\n",
    );
    expect(out).toBe("---\nname: x\ndescription: d\naliases: []\nsources: [a, b]\nupdated: 2026-12-05\nreview_after: 2027-01-01\nzeta: 1\n---\n- [stated] y\n");
  });
});

describe("formatFactLine and normaliseNewFactLine", () => {
  const meta = { by: "claude-code", at: "2026-12-05" };
  it("formats", () => {
    expect(formatFactLine("x", "stated", meta)).toBe("- [stated] x <!-- by:claude-code at:2026-12-05 -->");
  });
  it.each(["- [stated] Alex likes tea", "[stated] Alex likes tea", "  [stated] Alex likes tea   ", "* [stated] Alex likes tea"])("normalises %j", (raw) => {
    expect(normaliseNewFactLine(raw, meta)).toBe("- [stated] Alex likes tea <!-- by:claude-code at:2026-12-05 -->");
  });
  it("keeps existing metadata and fills gaps", () => {
    expect(normaliseNewFactLine("- [observed] a <!-- by:markscheme -->", meta)).toBe("- [observed] a <!-- by:markscheme at:2026-12-05 -->");
  });
  it.each(["Alex likes tea", "- Alex likes tea", "[maybe] x", "[stated]", "[stated] a\nb", "[stated] a\r", ""])("rejects %j", (raw) => {
    expect(() => normaliseNewFactLine(raw, meta)).toThrow(expect.objectContaining({ code: "INVALID_FORMAT" }));
  });
  it("rejects over-long lines", () => {
    expect(() => normaliseNewFactLine(`[stated] ${"a".repeat(LIMITS.maxLineChars)}`, meta)).toThrow(/longer than/);
  });
});

describe("validateBody", () => {
  it("allows headings, paragraphs, blanks, code and tagged items", () => {
    expect(() => validateBody("Intro\n\n## Section\n- [stated] a\n[inferred] b\n1. [observed] c\n```\n- untagged in code\n```\n")).not.toThrow();
  });
  it.each(["- untagged", "* untagged", "1. untagged", "  - [maybe] nested"])("rejects %j", (body) => {
    expect(() => validateBody(`## H\n${body}\n`, 5)).toThrow(expect.objectContaining({ code: "INVALID_FORMAT", details: { line: 7 } }));
  });
});

describe("security review: trailing metadata comment", () => {
  // The previous implementation, kept here as the reference for equivalence.
  const META_COMMENT = /\s*<!--([\s\S]*?)-->\s*$/;
  const reference = (raw: string) => {
    const t = /^\s*[-*+]\s+/.exec(raw);
    let rest = (t ? raw.slice(t[0].length) : raw).trim().replace(/^\[(stated|inferred|observed)\]\s*/i, "");
    const m = META_COMMENT.exec(rest);
    let by: string | undefined;
    let at: string | undefined;
    if (m) {
      by = /(?:^|\s)by:\s*([^\s]+)/.exec(m[1] ?? "")?.[1];
      at = /(?:^|\s)at:\s*(\d{4}-\d{2}-\d{2})/.exec(m[1] ?? "")?.[1];
      if (by || at) rest = rest.slice(0, m.index);
    }
    return { text: rest.trim(), by, at };
  };

  it.each([
    "- [stated] plain fact",
    "- [stated] fact <!-- by:claude-code at:2026-12-05 -->",
    "- [stated] fact <!-- by:a at:2026-01-01 -->   ",
    "- [stated] fact<!--by:a-->",
    "- [stated] a <!-- note --> b <!-- by:x at:2026-01-01 -->",
    "- [stated] a <!-- by:x --> b",
    "- [stated] a <!---->",
    "- [stated] a <!-->",
    "- [stated] a <!-- by:x -->-->",
    "- [stated] a <!-- <!-- by:y at:2026-02-02 -->",
    "- [stated] a\u00a0<!-- at:2026-03-03 -->\u2003",
    "- [inferred] <!-- by:only -->",
  ])("parses %j like the old regex", (raw) => {
    const ref = reference(raw);
    const fact = parseFactLine(raw, 1);
    if (ref.text === "") return expect(fact).toBeNull();
    expect(fact?.text).toBe(ref.text);
    expect(fact?.by).toBe(ref.by);
    expect(fact?.at).toBe(ref.at);
  });

  it("parses a long line with an unclosed comment opener in linear time", () => {
    const raw = "- [stated] x" + " ".repeat(65536) + "<!--";
    parseFactLine(raw.slice(0, 400), 1);
    const t0 = performance.now();
    parseFactLine(raw, 1);
    expect(performance.now() - t0).toBeLessThan(50);
  });
});
