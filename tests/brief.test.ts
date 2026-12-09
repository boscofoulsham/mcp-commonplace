import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildBrief, cleanFactText, snapshotFromDir } from "../src/cli/brief.ts";
import type { Snapshot } from "../src/core/types.ts";

const REPO = fileURLToPath(new URL("./fixtures/memory-repo", import.meta.url));
const NOW = new Date("2026-12-05T09:00:00Z");

function snap(files: Record<string, string>): Snapshot {
  return { head: "x", files: Object.entries(files).map(([path, content]) => ({ path, content, version: "v" })) };
}
function file(updated: string, ...lines: string[]): string {
  return `---\nname: n\ndescription: d\naliases: []\nsources: []\nupdated: ${updated}\n---\n${lines.join("\n")}\n`;
}

describe("cleanFactText", () => {
  it("strips bullet, tag, metadata and wikilinks and collapses whitespace", () => {
    expect(cleanFactText("- [stated]  See [[snoozly-launch]]   and [[a|the alias]].  <!-- by:x at:2026-12-01 -->")).toBe(
      "See snoozly-launch and the alias.",
    );
  });
  it("replaces em dashes", () => {
    const dash = "\u2014";
    const out = cleanFactText(`- [stated] Works Tuesday ${dash} Saturday${dash}ish`);
    expect(out).not.toContain(dash);
    expect(out).toBe("Works Tuesday, Saturday, ish");
  });
  it("shortens at a word boundary to 200 characters", () => {
    const out = cleanFactText(`- [stated] ${"alpha ".repeat(80)}`);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.endsWith("alpha")).toBe(true);
  });
});

describe("buildBrief on the synthetic repo", () => {
  it("orders profile, preferences, areas by recency, then lessons", async () => {
    const brief = buildBrief(await snapshotFromDir(REPO), { now: NOW });
    const lines = brief.split("\n");
    expect(lines[0]).toBe("About me (from my memory, as of 2026-12-05):");
    const idx = (s: string) => lines.findIndex((l) => l.includes(s));
    expect(idx("solo founder")).toBe(1);
    expect(idx("Keep answers short")).toBeGreaterThan(idx("Prefers British"));
    expect(idx("evening reminders")).toBeGreaterThan(idx("Keep answers short"));
    // Areas: 2026-12-04 (snoozly inferred), 2026-12-02 (website), then 2026-11-20 (snoozly launch).
    expect(idx("evening reminders")).toBeLessThan(idx("Cloudflare Pages"));
    expect(idx("Cloudflare Pages")).toBeLessThan(idx("March 2027"));
    expect(idx("tests passing")).toBeGreaterThan(idx("March 2027"));
    expect(idx("tests passing")).toBe(lines.length - 1);
  });

  it("strips tags, comments and brackets, skips History and other topics", async () => {
    const brief = buildBrief(await snapshotFromDir(REPO), { now: NOW });
    expect(brief).not.toMatch(/\[(stated|inferred|observed)\]|<!--|\[\[|\]\]/);
    expect(brief).toContain("see snoozly-launch.");
    expect(brief).not.toContain("Dozey");
    expect(brief).not.toContain("must not appear");
    expect(brief).not.toContain("\u2014");
  });

  it("never exceeds maxChars and never cuts mid-fact", async () => {
    const full = buildBrief(await snapshotFromDir(REPO), { now: NOW });
    const factLines = full.split("\n").slice(1);
    for (const max of [120, 200, 400, 700, 1500]) {
      const brief = buildBrief(await snapshotFromDir(REPO), { now: NOW, maxChars: max });
      expect(brief.length).toBeLessThanOrEqual(max);
      // Every line is a whole fact from the full brief (section budgets mean it is not always a prefix).
      for (const line of brief.split("\n").slice(1)) expect(factLines).toContain(line);
    }
  });

  it("dedupes and honours include", () => {
    const s = snap({
      "profile.md": file("2026-12-01", "- [stated] Same fact. <!-- by:a at:2026-12-01 -->"),
      "areas/a.md": file("2026-12-01", "- [stated] Same fact. <!-- by:a at:2026-12-01 -->", "- [stated] Other. <!-- by:a at:2026-12-02 -->"),
    });
    expect(buildBrief(s, { now: NOW }).split("\n")).toHaveLength(3);
    expect(buildBrief(s, { now: NOW, include: ["areas/"] })).toContain("Same fact.");
    expect(buildBrief(s, { now: NOW, include: ["profile.md"] }).split("\n")).toHaveLength(2);
  });

  it("sorts area facts by at, then by file updated", () => {
    const s = snap({
      "areas/old.md": file("2026-01-01", "- [stated] Undated old. <!-- by:a at:2026-01-01 -->"),
      "areas/new.md": file("2026-06-01", "- [stated] Newer file undated line."),
      "areas/mid.md": file("2026-02-01", "- [stated] Dated later. <!-- by:a at:2026-09-09 -->"),
    });
    const lines = buildBrief(s, { now: NOW }).split("\n").slice(1);
    expect(lines).toEqual(["- Dated later.", "- Newer file undated line.", "- Undated old."]);
  });
});

describe("brief budgets (lead additions)", () => {
  const snap = {
    head: "h",
    files: [
      { path: "profile.md", version: "v", content: "---\nname: profile\ndescription: d\n---\n- [stated] Email alex@example.com, phone 07700 900123\n" + Array.from({ length: 30 }, (_, i) => `- [stated] Profile fact number ${i} with some padding words to take space`).join("\n") + "\n" },
      { path: "preferences.md", version: "v", content: "---\nname: preferences\ndescription: d\n---\n- [stated] Prefers British English\n- [stated] No em dashes\n" },
    ],
  };
  it("reserves room for preferences even when the profile is long", () => {
    const out = buildBrief(snap, { maxChars: 800, now: new Date("2026-12-05") });
    expect(out.length).toBeLessThanOrEqual(800);
    expect(out).toContain("Prefers British English");
  });
  it("drops contact details unless asked", () => {
    expect(buildBrief(snap, { maxChars: 800, now: new Date("2026-12-05") })).not.toContain("alex@example.com");
    expect(buildBrief(snap, { maxChars: 800, now: new Date("2026-12-05"), includeContact: true })).toContain("alex@example.com");
  });
});

describe("buildBrief and v2 dates", () => {
  it("leaves out superseded lines and lines that start after today", () => {
    const profile = file(
      "2026-12-05",
      "- [stated] Snoozly launches on 3 March 2027. <!-- by:x at:2026-11-02 until:2026-12-01 superseded_by:Lb0000001 -->",
      "- [stated] Snoozly launches on 14 April 2027. <!-- by:x at:2026-12-01 id:Lb0000001 supersedes:La0000001 -->",
      "- [stated] Office moves to York. <!-- by:x at:2026-12-01 from:2027-01-01 -->",
      "- [stated] Old desk note. <!-- by:x at:2026-01-01 superseded_by:Lmissing1 -->",
    );
    const brief = buildBrief(snap({ "profile.md": profile }), { now: NOW });
    expect(brief).toContain("14 April 2027");
    expect(brief).not.toContain("3 March 2027");
    expect(brief).not.toContain("York");
    expect(brief).not.toContain("Old desk note");
  });
});

describe("buildBrief text", () => {
  it("uses the parsed fact text, so a note after an inline comment is not shown", () => {
    const profile = file("2026-12-05", "- [stated] Alpha <!-- note --> beta gamma. <!-- by:a at:2026-11-02 -->");
    const brief = buildBrief(snap({ "profile.md": profile }), { now: NOW });
    expect(brief).toContain("- Alpha");
    expect(brief).not.toContain("beta gamma");
  });
});

