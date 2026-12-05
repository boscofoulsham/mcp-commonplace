import { describe, expect, it } from "vitest";
import { parseMemoryFile } from "../src/core/format.ts";
import { isFactStale, isFileStale, parseDay, reviewWindowDays } from "../src/core/staleness.ts";
import type { Frontmatter } from "../src/core/types.ts";

const now = new Date("2026-12-05T12:00:00Z");
const fm = (extra: Partial<Frontmatter> = {}): Frontmatter => ({ name: "x", description: "", aliases: [], sources: [], extra: {}, ...extra });

describe("reviewWindowDays", () => {
  it.each([
    ["preferences.md", 180],
    ["areas/snoozly.md", 90],
    ["people/alex-example.md", 365],
    ["topics/x.md", 180],
    ["profile.md", 365],
    ["projects/snoozly/areas/a.md", 90],
    ["projects/snoozly/people/a.md", 365],
    ["projects/snoozly/preferences.md", 180],
    ["projects/snoozly/index.md", 180],
  ])("%s is %i days", (p, d) => {
    expect(reviewWindowDays(p)).toBe(d);
  });
});

describe("isFactStale", () => {
  it("uses the fact date against the window", () => {
    expect(isFactStale({ at: "2026-09-01" }, fm(), "areas/a.md", now)).toBe(true); // 95 days
    expect(isFactStale({ at: "2026-09-10" }, fm(), "areas/a.md", now)).toBe(false); // 86 days
    expect(isFactStale({ at: "2026-09-01" }, fm(), "topics/a.md", now)).toBe(false);
  });
  it("falls back to the file updated date", () => {
    expect(isFactStale({}, fm({ updated: "2025-01-01" }), "people/a.md", now)).toBe(true);
    expect(isFactStale({}, fm({ updated: "2026-01-01" }), "people/a.md", now)).toBe(false);
  });
  it("treats undated facts as fresh", () => {
    expect(isFactStale({}, fm(), "areas/a.md", now)).toBe(false);
  });
  it("lets review_after override the window", () => {
    expect(isFactStale({ at: "2026-01-01" }, fm({ review_after: "2027-01-01" }), "areas/a.md", now)).toBe(false);
    expect(isFactStale({ at: "2026-11-30" }, fm({ review_after: "2026-12-01" }), "areas/a.md", now)).toBe(true);
    expect(isFactStale({ at: "2026-12-03" }, fm({ review_after: "2026-12-01" }), "areas/a.md", now)).toBe(false);
  });
});

describe("isFileStale", () => {
  it("checks review_after and updated", () => {
    expect(isFileStale(parseMemoryFile("---\nname: a\nupdated: 2026-01-01\n---\n"), "areas/a.md", now)).toBe(true);
    expect(isFileStale(parseMemoryFile("---\nname: a\nupdated: 2026-11-01\n---\n"), "areas/a.md", now)).toBe(false);
    expect(isFileStale(parseMemoryFile("---\nname: a\nupdated: 2026-11-01\nreview_after: 2026-11-15\n---\n"), "areas/a.md", now)).toBe(true);
    expect(isFileStale(parseMemoryFile("---\nname: a\nupdated: 2026-01-01\nreview_after: 2027-06-01\n---\n"), "areas/a.md", now)).toBe(false);
  });
  it("falls back to the newest fact date, and is fresh with no dates", () => {
    expect(isFileStale(parseMemoryFile("- [stated] a <!-- by:x at:2026-01-01 -->\n- [stated] b <!-- by:x at:2026-11-30 -->\n"), "areas/a.md", now)).toBe(false);
    expect(isFileStale(parseMemoryFile("- [stated] a <!-- by:x at:2026-01-01 -->\n"), "areas/a.md", now)).toBe(true);
    expect(isFileStale(parseMemoryFile("- [stated] a\n"), "areas/a.md", now)).toBe(false);
  });
  it("parseDay rejects invalid dates", () => {
    expect(parseDay("2026-02-30")).toBeUndefined();
    expect(parseDay("soon")).toBeUndefined();
    expect(parseDay("2026-02-28")?.toISOString()).toBe("2026-02-28T00:00:00.000Z");
  });
});
