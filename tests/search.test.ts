import { describe, expect, it } from "vitest";
import { searchSnapshot, stem, tokenise } from "../src/core/search.ts";
import type { Snapshot } from "../src/core/types.ts";

const now = new Date("2026-12-05T00:00:00Z");

function snap(files: Record<string, string>): Snapshot {
  return { head: "h", files: Object.entries(files).map(([path, content], i) => ({ path, content, version: `v${i}` })) };
}

const SNAP = snap({
  "areas/snoozly.md": `---
name: snoozly
description: Sleep tracking app; read for product or pricing questions.
aliases: [Dozer]
updated: 2026-12-01
---
- [stated] Built with Expo and Supabase. <!-- by:claude-code at:2026-12-01 -->
- [inferred] Pricing should start with a free tier. <!-- by:claude-work at:2026-08-01 -->
`,
  "people/alex-example.md": `---
name: Alex Example
description: Co-founder; read before meetings with Alex.
updated: 2026-11-01
---
- [stated] Alex prefers morning meetings. <!-- by:claude-personal at:2026-11-01 -->
- [stated] Alex runs the Snoozly pricing experiments. <!-- by:claude-personal at:2026-10-01 -->
Plain paragraph mentioning holidays in Cornwall.
`,
  "topics/cooking.md": `---
name: cooking
description: Recipes and kitchen notes.
---
- [stated] Likes slow cooked stews.
`,
  "evals/handbacks/2026-12.jsonl": `{"task":"pricing"}\n`,
  "README.md": "pricing pricing pricing\n",
});

describe("tokenise", () => {
  it("lowercases, strips punctuation, stop words and stems", () => {
    expect(tokenise("The Meetings, with Alex's team!")).toEqual(["meet", "alex", "team"]);
    expect(stem("stories")).toBe("story");
    expect(stem("running")).toBe("run");
    expect(stem("cooked")).toBe("cook");
    expect(stem("boxes")).toBe("box");
    expect(stem("glass")).toBe("glass");
  });
  it("ignores metadata comments", () => {
    expect(tokenise("x <!-- by:claude at:2026-01-01 -->")).toEqual(["x"]);
  });
});

describe("searchSnapshot", () => {
  it("returns nothing for empty or stop-word queries", () => {
    expect(searchSnapshot(SNAP, "  the  ", { now })).toEqual([]);
  });

  it("matches with stemming and returns path, line, tag, date, version", () => {
    const r = searchSnapshot(SNAP, "meeting", { now });
    expect(r[0]).toMatchObject({ path: "people/alex-example.md", line: 6, tag: "stated", at: "2026-11-01", version: "v1", stale: false });
  });

  it("boosts facts in files whose name or aliases match", () => {
    const s = snap({
      "topics/databases.md": "- [stated] Uses Supabase. <!-- by:x at:2026-12-01 -->\n",
      "areas/snoozly.md": "---\nname: snoozly\naliases: [Dozer]\n---\n- [stated] Uses Supabase. <!-- by:x at:2026-01-01 -->\n",
    });
    expect(searchSnapshot(s, "snoozly supabase", { now })[0]?.path).toBe("areas/snoozly.md");
    expect(searchSnapshot(s, "dozer supabase", { now })[0]?.path).toBe("areas/snoozly.md");
    expect(searchSnapshot(s, "supabase", { now })[0]?.path).toBe("topics/databases.md"); // recency
  });

  it("ranks a line containing the exact phrase highly", () => {
    const r = searchSnapshot(SNAP, "snoozly pricing", { now });
    expect(r[0]?.text).toBe("Alex runs the Snoozly pricing experiments.");
    expect(r.map((x) => x.path)).toContain("areas/snoozly.md");
  });

  it("gives an exact phrase bonus", () => {
    const r = searchSnapshot(SNAP, "free tier", { now });
    expect(r[0]?.text).toContain("free tier");
    expect(r[0]?.score).toBeGreaterThan(3);
  });

  it("breaks ties by recency", () => {
    const s = snap({
      "topics/a.md": "- [stated] tea is good <!-- by:x at:2026-01-01 -->\n",
      "topics/b.md": "- [stated] tea is good <!-- by:x at:2026-11-01 -->\n",
    });
    expect(searchSnapshot(s, "tea", { now }).map((r) => r.path)).toEqual(["topics/b.md", "topics/a.md"]);
  });

  it("returns a frontmatter hit when only metadata matches", () => {
    const r = searchSnapshot(SNAP, "recipes", { now });
    expect(r).toEqual([expect.objectContaining({ path: "topics/cooking.md", line: 1, text: "Recipes and kitchen notes.", tag: null })]);
    const byAlias = searchSnapshot(SNAP, "dozer", { now });
    expect(byAlias[0]).toMatchObject({ path: "areas/snoozly.md", line: 1 });
  });

  it("searches untagged plain lines too", () => {
    const r = searchSnapshot(SNAP, "cornwall", { now });
    expect(r[0]).toMatchObject({ path: "people/alex-example.md", line: 8, tag: null });
  });

  it("marks stale lines", () => {
    const r = searchSnapshot(SNAP, "free tier", { now });
    expect(r[0]?.stale).toBe(true); // areas window 90 days, line dated 2026-08-01
  });

  it("filters by prefix, applies limit and ignores eval and non-memory files", () => {
    expect(searchSnapshot(SNAP, "pricing", { now, prefix: "people/" }).every((r) => r.path.startsWith("people/"))).toBe(true);
    expect(searchSnapshot(SNAP, "pricing", { now, limit: 1 })).toHaveLength(1);
    const paths = searchSnapshot(SNAP, "pricing", { now }).map((r) => r.path);
    expect(paths).not.toContain("README.md");
    expect(paths.some((p) => p.startsWith("evals/"))).toBe(false);
  });
});

describe("security review: comment stripping", () => {
  it("strips HTML comments like the old lazy regex", () => {
    const old = (t: string) => t.replace(/<!--[\s\S]*?-->/g, " ");
    for (const t of ["a <!-- b --> c", "a <!-- b", "<!---->x<!-- y -->z", "a --> b <!-- c --> d <!-- e", "<!-- <!-- x --> y -->", "<!-->x-->"]) {
      expect(tokenise(t)).toEqual(tokenise(old(t)));
    }
    expect(tokenise("alpha <!-- by:claude-code at:2026-12-05 --> beta")).toEqual(["alpha", "beta"]);
    expect(tokenise("alpha <!-- open beta")).toEqual(["alpha", "open", "beta"]);
  });

  it("runs in linear time on many unclosed comment openers", () => {
    const text = "<!--".repeat(16384);
    tokenise(text.slice(0, 400));
    const t0 = performance.now();
    tokenise(text);
    expect(performance.now() - t0).toBeLessThan(50);
  });
});
