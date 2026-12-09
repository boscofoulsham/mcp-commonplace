import { describe, expect, it } from "vitest";
import { computeLineId, parseMemoryFile } from "../src/core/format.ts";
import { buildCorpus, passageText } from "../src/core/retrieval/index.ts";
import { searchSnapshot } from "../src/core/search.ts";
import type { RetrievalDoc, Snapshot } from "../src/core/types.ts";

const now = new Date("2026-12-09T10:00:00Z");

function snap(files: Record<string, string>, head = "h"): Snapshot {
  return { head, files: Object.entries(files).map(([path, content], i) => ({ path, content, version: `v${i}` })) };
}

const SNOOZLY = [
  "---",
  "name: snoozly",
  "description: Snoozly, a fictional bedtime-routine app; read for product questions.",
  "aliases: [Snoozly app, Dozey]",
  "updated: 2026-12-05",
  "---",
  "- [stated] Built with Expo and Supabase. <!-- by:claude at:2026-12-05 -->",
  "Plain paragraph about the roadmap.",
  "",
  "```",
  "- [stated] Inside a fence, never searchable. <!-- by:claude at:2026-12-05 -->",
  "```",
  "## Launch",
  "- [inferred] Beta users like evening reminders. <!-- by:claude at:2026-11-01 id:Labc12345 -->",
  "- [stated] Launches on 3 March 2027. <!-- by:claude at:2026-11-02 key:snoozly.launch from:2026-11-02 until:2026-12-09 superseded_by:L0b7d93f1 -->",
  "Plain paragraph about the roadmap.",
  "    # indented hash line",
  "## History",
  "- [stated] Previously named Dozey.",
].join("\n");

function byLine(docs: RetrievalDoc[], path: string): Map<number, RetrievalDoc> {
  return new Map(docs.filter((d) => d.path === path && !d.fileLevel).map((d) => [d.line, d]));
}

describe("buildCorpus", () => {
  const docs = buildCorpus(snap({ "areas/snoozly.md": SNOOZLY }, "corpus-main"), now);
  const lines = byLine(docs, "areas/snoozly.md");
  const facts = parseMemoryFile(SNOOZLY).facts;

  it("makes one file-level doc from the frontmatter", () => {
    const file = docs.find((d) => d.fileLevel)!;
    expect(file).toMatchObject({
      id: "areas/snoozly.md#file",
      lineId: "file",
      line: 1,
      text: "Snoozly, a fictional bedtime-routine app; read for product questions.",
      tag: null,
      fileName: "snoozly",
      aliases: ["Snoozly app", "Dozey"],
      updated: "2026-12-05",
      version: "v0",
      stale: false,
    });
    expect(docs.filter((d) => d.fileLevel)).toHaveLength(1);
  });

  it("uses the parser's fact ids, with an explicit id winning", () => {
    for (const f of facts) {
      const d = lines.get(f.line)!;
      expect(d.id).toBe(`areas/snoozly.md#${f.id}`);
      expect(d.lineId).toBe(f.id);
      expect(d.text).toBe(f.text);
    }
    expect(lines.get(14)!.lineId).toBe("Labc12345");
  });

  it("carries tags, dates, sections and the temporal fields", () => {
    expect(lines.get(7)).toMatchObject({ tag: "stated", at: "2026-12-05" });
    expect(lines.get(7)!.section).toBeUndefined();
    expect(lines.get(14)).toMatchObject({ tag: "inferred", section: "Launch" });
    expect(lines.get(15)).toMatchObject({
      key: "snoozly.launch",
      from: "2026-11-02",
      until: "2026-12-09",
      supersededBy: "L0b7d93f1",
      section: "Launch",
    });
    expect(lines.get(19)).toMatchObject({ tag: "stated", section: "History", text: "Previously named Dozey." });
  });

  it("includes plain lines with computed ids, numbering repeats like the parser", () => {
    const first = lines.get(8)!;
    const second = lines.get(16)!;
    const id = computeLineId("Plain paragraph about the roadmap.");
    expect(first).toMatchObject({ lineId: id, tag: null, text: "Plain paragraph about the roadmap." });
    expect(second).toMatchObject({ lineId: `${id}-2`, section: "Launch" });
  });

  it("skips headings, blank lines, fences and fenced content", () => {
    expect([...lines.keys()].sort((a, b) => a - b)).toEqual([7, 8, 14, 15, 16, 19]);
    expect(docs.some((d) => d.text.includes("Inside a fence"))).toBe(false);
    expect(new Set(docs.map((d) => d.id)).size).toBe(docs.length);
  });

  it("covers exactly the lines v1 search can return, except fenced content", () => {
    const v1 = ["built", "paragraph", "beta", "launches", "dozey", "fence"].flatMap((q) =>
      searchSnapshot(snap({ "areas/snoozly.md": SNOOZLY }), q, { now, limit: 100 }),
    );
    // v1 scores lines inside a fence (line 11) as plain text; v2 deliberately does not.
    expect(new Set(v1.map((r) => r.line))).toEqual(new Set([7, 8, 11, 14, 15, 16, 19]));
    for (const r of v1.filter((x) => x.line !== 11)) {
      const d = r.line === 1 ? docs.find((x) => x.fileLevel) : lines.get(r.line);
      expect(d, `line ${r.line}`).toBeDefined();
      if (r.line !== 1) expect(d!.text).toBe(r.text);
    }
  });

  it("handles v1 files without frontmatter or metadata", () => {
    const d = buildCorpus(snap({ "topics/sleep-science.md": "- [stated] Naps help.\nJust a note.\n" }, "corpus-v1"), now);
    expect(d.map((x) => [x.id.split("#")[1], x.line, x.text])).toEqual([
      ["file", 1, "sleep-science"],
      [parseMemoryFile("- [stated] Naps help.").facts[0]!.id, 1, "Naps help."],
      [computeLineId("Just a note."), 2, "Just a note."],
    ]);
    expect(d[0]).toMatchObject({ fileName: "sleep-science", description: "", aliases: [], stale: false });
    expect(d[0]!.updated).toBeUndefined();
  });

  it("skips non-memory paths", () => {
    const d = buildCorpus(
      snap({ "evals/handbacks/2026-12.jsonl": "{}", "README.md": "- [stated] Not memory.", "notes/x.md": "- [stated] No.", "profile.md": "- [stated] Alex Example." }, "corpus-paths"),
      now,
    );
    expect([...new Set(d.map((x) => x.path))]).toEqual(["profile.md"]);
  });

  it("marks stale lines with the section's review window", () => {
    const d = buildCorpus(snap({ "areas/old.md": "- [stated] Old fact. <!-- by:c at:2026-01-01 -->\n- [stated] New fact. <!-- by:c at:2026-12-01 -->" }, "corpus-stale"), now);
    expect(d.filter((x) => !x.fileLevel).map((x) => x.stale)).toEqual([true, false]);
  });

  it("caches per head and day, and never serves another snapshot's corpus under the same head", () => {
    const s = snap({ "areas/a.md": "- [stated] Alpha." }, "corpus-cache");
    const first = buildCorpus(s, now);
    expect(buildCorpus({ ...s, files: s.files.map((f) => ({ ...f })) }, new Date("2026-12-09T23:00:00Z"))).toBe(first);
    expect(buildCorpus(s, new Date("2026-12-10T00:00:00Z"))).not.toBe(first);
    const changed = buildCorpus(snap({ "areas/a.md": "- [stated] Alphb." }, "corpus-cache"), now);
    expect(changed).not.toBe(first);
    expect(changed[1]!.text).toBe("Alphb.");
  });

  it("evicts the least recently used snapshot after four", () => {
    const s = snap({ "areas/a.md": "- [stated] Kept." }, "lru-0");
    const first = buildCorpus(s, now);
    for (let i = 1; i <= 3; i++) buildCorpus(snap({ "areas/a.md": "- [stated] x" }, `lru-${i}`), now);
    expect(buildCorpus(s, now)).toBe(first); // still cached, and now most recently used
    for (let i = 4; i <= 7; i++) buildCorpus(snap({ "areas/a.md": "- [stated] x" }, `lru-${i}`), now);
    expect(buildCorpus(s, now)).not.toBe(first);
  });

  it("freezes the shared corpus", () => {
    expect(Object.isFrozen(docs)).toBe(true);
    expect(Object.isFrozen(docs[0])).toBe(true);
    expect(() => (docs as RetrievalDoc[]).push(docs[0]!)).toThrow(TypeError);
  });

  it("returns an empty corpus for an empty snapshot", () => {
    expect(buildCorpus({ head: "", files: [] }, now)).toEqual([]);
  });
});

describe("passageText", () => {
  const docs = buildCorpus(snap({ "areas/snoozly.md": SNOOZLY }, "corpus-main"), now);
  it("gives a bare fact its file and section", () => {
    expect(passageText(docs.find((d) => d.line === 19)!)).toBe("snoozly (History): Previously named Dozey.");
    expect(passageText(docs.find((d) => d.line === 7)!)).toBe("snoozly: Built with Expo and Supabase.");
  });
  it("does not repeat a file name that is also the text", () => {
    const d = buildCorpus(snap({ "topics/naps.md": "- [stated] x" }, "corpus-naps"), now);
    expect(passageText(d[0]!)).toBe("naps");
    expect(passageText(docs[0]!)).toBe("snoozly: Snoozly, a fictional bedtime-routine app; read for product questions.");
  });
});
