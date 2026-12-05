import { describe, expect, it } from "vitest";
import { isMemoryPath, normalisePath, sectionOf, slugOf } from "../src/core/paths.ts";
import { MemoryError } from "../src/core/types.ts";

const GOOD = [
  "profile.md",
  "preferences.md",
  "areas/snoozly.md",
  "people/alex-example.md",
  "topics/agent-lessons.md",
  "topics/0-to-1.md",
  "projects/snoozly/profile.md",
  "projects/snoozly/preferences.md",
  "projects/snoozly/index.md",
  "projects/snoozly/overview.md",
  "projects/snoozly/snoozly.md",
  "projects/snoozly/areas/growth.md",
  "projects/snoozly/people/alex-example.md",
  "projects/snoozly/topics/pricing.md",
  `topics/${"a".repeat(64)}.md`,
];

const BAD = [
  "",
  "/profile.md",
  "areas/../profile.md",
  "../profile.md",
  "areas/./snoozly.md",
  "areas//snoozly.md",
  "areas/",
  "areas/snoozly.md/",
  "areas\\snoozly.md",
  "areas/snoozly%2emd",
  "areas/%2e%2e/x.md",
  "areas/snoozly.txt",
  "areas/snoozly",
  "areas/.hidden.md",
  ".git/config",
  "areas/Snoozly.md",
  "Profile.md",
  "areas/snoozly .md",
  "areas/snoo zly.md",
  "areas/snoozly\u0000.md",
  "areas/snoozly\n.md",
  "areas/sn\u043Eozly.md", // Cyrillic o
  "areas/snoozly\u200B.md", // zero-width space
  "areas/snoozly\u202E.md", // right-to-left override
  "\uFF0Fprofile.md", // fullwidth solidus
  "areas/snoozly\u2024md", // one dot leader
  "areas/-snoozly.md",
  "areas/snoozly_app.md",
  `topics/${"a".repeat(65)}.md`,
  "areas/sub/snoozly.md",
  "projects/snoozly/areas/sub/x.md",
  "projects/snoozly/extra/x.md",
  "projects/snoozly/notes.md",
  "projects/snoozly",
  "projects/Snoozly/profile.md",
  "projects/snoozly/areas/",
  "projects/snoozly/areas",
  "notes/snoozly.md",
  "readme.md",
  "README.md",
  "evals/handbacks/2026-12.jsonl",
  "evals/reports/2026-W49.md",
  "~/profile.md",
  "areas/snoozly.md.md",
  "a/b/c/d/e.md",
  "C:/profile.md",
  "areas/con:snoozly.md",
];

describe("normalisePath", () => {
  it.each(GOOD)("accepts %s", (p) => {
    expect(normalisePath(p)).toBe(p);
    expect(isMemoryPath(p)).toBe(true);
  });

  it("has at least 25 bad cases", () => {
    expect(BAD.length).toBeGreaterThanOrEqual(25);
  });

  it.each(BAD.map((p) => [JSON.stringify(p), p]))("rejects %s", (_label, p) => {
    let err: unknown;
    try {
      normalisePath(p);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MemoryError);
    expect((err as MemoryError).code).toBe("INVALID_PATH");
    expect((err as MemoryError).hint).toContain("Valid paths:");
    expect(isMemoryPath(p)).toBe(false);
  });

  it("never echoes control or non-ASCII characters in the message", () => {
    try {
      normalisePath("areas/x\u0007\u202E.md");
    } catch (e) {
      expect((e as MemoryError).message).not.toMatch(/[^\x20-\x7e]/);
    }
  });

  it("suggests the lowercase form", () => {
    expect(() => normalisePath("areas/Snoozly.md")).toThrow(/lowercase/);
    try {
      normalisePath("areas/Snoozly.md");
    } catch (e) {
      expect((e as MemoryError).hint).toContain('"areas/snoozly.md"');
    }
  });

  it("accepts eval logs only with allowEvals", () => {
    expect(normalisePath("evals/handbacks/2026-12.jsonl", { allowEvals: true })).toBe("evals/handbacks/2026-12.jsonl");
    expect(normalisePath("evals/outcomes/2027-01.jsonl", { allowEvals: true })).toBe("evals/outcomes/2027-01.jsonl");
    expect(() => normalisePath("evals/outcomes/2027-01.jsonl")).toThrow(MemoryError);
    for (const bad of ["evals/handbacks/2026-13.jsonl", "evals/handbacks/2026-12.md", "evals/reports/2026-W49.md", "evals/x.jsonl", "evals/handbacks/../2026-12.jsonl"]) {
      expect(() => normalisePath(bad, { allowEvals: true })).toThrow(MemoryError);
    }
  });
});

describe("sectionOf", () => {
  it.each([
    ["profile.md", "profile"],
    ["preferences.md", "preferences"],
    ["areas/snoozly.md", "areas"],
    ["people/alex-example.md", "people"],
    ["topics/x.md", "topics"],
    ["projects/snoozly/areas/a.md", "areas"],
    ["projects/snoozly/people/a.md", "people"],
    ["projects/snoozly/topics/a.md", "topics"],
    ["projects/snoozly/profile.md", "profile"],
    ["projects/snoozly/preferences.md", "preferences"],
    ["projects/snoozly/index.md", "projects"],
    ["projects/snoozly/snoozly.md", "projects"],
    ["evals/handbacks/2026-12.jsonl", "evals"],
  ])("%s is %s", (p, s) => {
    expect(sectionOf(p)).toBe(s);
  });

  it("slugOf strips the extension", () => {
    expect(slugOf("people/alex-example.md")).toBe("alex-example");
  });
});
