import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importExport, mapExportPath, renderImportReport } from "../src/cli/import.ts";
import { parseMemoryFile } from "../src/core/format.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/claude-export", import.meta.url));
const NOW = new Date("2026-12-05T10:00:00Z");

let tmp: string;
let out: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "commonplace-import-"));
  out = join(tmp, "clone");
  await mkdir(out);
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const res: string[] = [];
  for (const e of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) res.push(...(await listFiles(dir, rel)));
    else res.push(rel);
  }
  return res.sort();
}

describe("mapExportPath", () => {
  it("maps top-level, project and odd names", () => {
    expect(mapExportPath("README.md")).toBeNull();
    expect(mapExportPath("profile.md")).toBe("profile.md");
    expect(mapExportPath("areas/snoozly.md")).toBe("areas/snoozly.md");
    expect(mapExportPath("project-snoozly-web/index.md")).toBe("projects/snoozly-web/index.md");
    expect(mapExportPath("project-snoozly-web/ways-of-working.md")).toBe("projects/snoozly-web/topics/ways-of-working.md");
    expect(mapExportPath("project-snoozly-web/areas/launch.md")).toBe("projects/snoozly-web/areas/launch.md");
  });
});

describe("importExport on the synthetic export", () => {
  it("maps, normalises and reports", async () => {
    const report = await importExport({ from: FIXTURE, to: out, now: NOW });
    const files = await listFiles(out);
    expect(files).toEqual([
      "areas/sleep-research.md",
      "areas/snoozly.md",
      "people/jamie-rivera.md",
      "preferences.md",
      "profile.md",
      "projects/snoozly-web/areas/launch.md",
      "projects/snoozly-web/index.md",
      "projects/snoozly-web/overview.md",
      "projects/snoozly-web/preferences.md",
      "projects/snoozly-web/profile.md",
      "projects/snoozly-web/topics/decisions-and-learnings.md",
      "projects/snoozly-web/topics/ways-of-working.md",
      "topics/bedtime-routines.md",
    ]);
    expect(report.filesMapped).toBe(14);
    expect(report.created).toBe(13);
    expect(report.merged).toBe(0);
    expect(report.skippedPrivacy).toBe(1);
    expect(report.untaggedTagged).toBe(2);
    expect(report.overLongLines).toBe(0);
    expect(report.duplicatesSkipped).toBe(0);
    expect(report.factsAdded).toBeGreaterThan(20);
    expect(report.unmapped).toEqual([]);
  });

  it("handles every quirk", async () => {
    await importExport({ from: FIXTURE, to: out, now: NOW, client: "import" });
    const profile = parseMemoryFile(await readFile(join(out, "profile.md"), "utf8"));
    expect(profile.frontmatter.name).toBe("Alex Example");
    expect(profile.frontmatter.description).toBe("Who Alex is; read at the start of any conversation.");
    expect(profile.frontmatter.aliases).toEqual(["Alex", "A. Example"]);
    expect(profile.frontmatter.sources).toEqual(["cowork", "chat", "import"]);
    expect(profile.frontmatter.updated).toBe("2026-12-05");

    // Bullet-less lines gain a bullet and metadata.
    const prefs = await readFile(join(out, "preferences.md"), "utf8");
    expect(prefs).toContain("- [stated] Keep answers short and lead with the answer. <!-- by:import at:2026-12-05 -->");
    expect(prefs).toContain("[[writing-style]]");
    expect(parseMemoryFile(prefs).frontmatter.aliases).toEqual([]);

    const snoozly = await readFile(join(out, "areas/snoozly.md"), "utf8");
    // Untagged list items become [stated].
    expect(snoozly).toContain("- [stated] Near-term targets: 500 beta users and a stable onboarding flow. <!-- by:import at:2026-12-05 -->");
    expect(snoozly).toContain("Related: [[snoozly-pricing]]");
    // Sections kept, including an empty one and a dated one.
    for (const h of ["## Tech stack", "## Pipeline as agreed 13 Sept 2026", "## History", "## Later notes"]) {
      expect(snoozly).toContain(h);
    }
    expect(snoozly).toContain("[[snoozly-launch]]");
    // 1,500 character line kept.
    expect(snoozly.split("\n").some((l) => l.length > 1400)).toBe(true);
    const parsed = parseMemoryFile(snoozly);
    expect(parsed.facts.every((f) => f.tag !== null && f.by === "import" && f.at === "2026-12-05")).toBe(true);
    expect(parsed.facts.find((f) => f.text.includes("Dozey"))?.section).toBe("History");

    // Missing sources and aliases.
    const sleep = parseMemoryFile(await readFile(join(out, "areas/sleep-research.md"), "utf8"));
    expect(sleep.frontmatter.sources).toEqual(["import"]);
    expect(sleep.frontmatter.aliases).toEqual([]);
    const jamie = parseMemoryFile(await readFile(join(out, "people/jamie-rivera.md"), "utf8"));
    expect(jamie.frontmatter.sources).toEqual(["import"]);
    expect(jamie.frontmatter.aliases).toEqual(["Jamie"]);

    // Project mapping.
    const ways = parseMemoryFile(await readFile(join(out, "projects/snoozly-web/topics/ways-of-working.md"), "utf8"));
    expect(ways.frontmatter.name).toBe("ways-of-working");
    expect(ways.facts.map((f) => f.tag)).toEqual(["stated", "stated"]);
  });

  it("skips files with privacy findings and reports categories and lines without excerpts", async () => {
    const report = await importExport({ from: FIXTURE, to: out, now: NOW });
    expect(await listFiles(out)).not.toContain("topics/travel-notes.md");
    expect(report.privacySkips).toHaveLength(1);
    const skip = report.privacySkips[0]!;
    expect(skip.path).toBe("topics/travel-notes.md");
    expect(skip.findings[0]?.category).toBe("payment_card");
    expect(skip.findings[0]?.line).toBeGreaterThan(0);
    const text = renderImportReport(report);
    expect(text).toContain("topics/travel-notes.md: payment_card at line");
    expect(text).not.toContain("4242");
    expect(text).not.toContain("\u2014");
  });

  it("is idempotent: a second run adds nothing", async () => {
    await importExport({ from: FIXTURE, to: out, now: NOW });
    const before = await Promise.all((await listFiles(out)).map((f) => readFile(join(out, f), "utf8")));
    const second = await importExport({ from: FIXTURE, to: out, now: NOW });
    const after = await Promise.all((await listFiles(out)).map((f) => readFile(join(out, f), "utf8")));
    expect(second.factsAdded).toBe(0);
    expect(second.created).toBe(0);
    expect(second.merged).toBe(13);
    expect(second.unchanged).toBe(13);
    expect(second.duplicatesSkipped).toBeGreaterThan(20);
    expect(after).toEqual(before);
  });

  it("dry run writes nothing but reports the same counts", async () => {
    const dry = await importExport({ from: FIXTURE, to: out, now: NOW, dryRun: true });
    expect(await listFiles(out)).toEqual([]);
    const real = await importExport({ from: FIXTURE, to: out, now: NOW });
    expect(dry.dryRun).toBe(true);
    expect(dry.factsAdded).toBe(real.factsAdded);
    expect(dry.created).toBe(real.created);
    expect(renderImportReport(dry)).toContain("dry run");
  });

  it("merges into an existing file, keeping its values and appending only new facts", async () => {
    await mkdir(join(out, "areas"), { recursive: true });
    await writeFile(
      join(out, "areas/snoozly.md"),
      [
        "---",
        "name: snoozly-existing",
        "description: Existing description.",
        "aliases: [Zzz]",
        "sources: [claude-code]",
        "updated: 2026-11-01",
        "---",
        "- [inferred] Launch target is the first week of March 2027, see [[snoozly-launch]]. <!-- by:claude-code at:2026-11-01 -->",
        "",
        "## History",
        "- [stated] Older fact. <!-- by:claude-code at:2026-10-01 -->",
        "",
        "## Notes",
        "- [stated] Keep me. <!-- by:claude-code at:2026-10-02 -->",
        "",
      ].join("\n"),
    );
    const report = await importExport({ from: FIXTURE, to: out, now: NOW });
    expect(report.merged).toBe(1);
    expect(report.created).toBe(12);
    const merged = await readFile(join(out, "areas/snoozly.md"), "utf8");
    const parsed = parseMemoryFile(merged);
    expect(parsed.frontmatter.name).toBe("snoozly-existing");
    expect(parsed.frontmatter.description).toBe("Existing description.");
    expect(parsed.frontmatter.aliases).toEqual(["Zzz", "Snoozly app", "Snooze"]);
    expect(parsed.frontmatter.sources).toEqual(["claude-code", "cowork", "chat", "import"]);
    expect(parsed.frontmatter.updated).toBe("2026-12-05");
    // The duplicate (different tag) was not added again and the existing tag stays.
    expect(parsed.facts.filter((f) => f.text.startsWith("Launch target"))).toHaveLength(1);
    expect(parsed.facts.find((f) => f.text.startsWith("Launch target"))?.tag).toBe("inferred");
    expect(merged).toContain("Keep me.");
    // The History fact from the export lands in the existing History section, before ## Notes.
    expect(parsed.facts.find((f) => f.text.includes("Dozey"))?.section).toBe("History");
    expect(merged.indexOf("Dozey")).toBeLessThan(merged.indexOf("## Notes"));
    // Top-level facts land before the first section.
    expect(merged.indexOf("Snoozly is a bedtime-routine app")).toBeLessThan(merged.indexOf("## History"));
    expect(report.duplicatesSkipped).toBe(1);
  });

  it("reports over-long lines and does not import them", async () => {
    const src = join(tmp, "export");
    await mkdir(join(src, "areas"), { recursive: true });
    await writeFile(
      join(src, "areas/long.md"),
      `---\nname: long\ndescription: Long.\n---\n- [stated] ${"word ".repeat(450)}\n- [stated] Short fact.\n`,
    );
    const report = await importExport({ from: src, to: out, now: NOW });
    expect(report.overLongLines).toBe(1);
    expect(report.longLines[0]).toMatchObject({ path: "areas/long.md", line: 5 });
    expect(report.factsAdded).toBe(1);
    expect(await readFile(join(out, "areas/long.md"), "utf8")).not.toContain("wordword");
    expect(renderImportReport(report)).toContain("Over-long lines");
  });

  it("rejects a missing export folder", async () => {
    await expect(importExport({ from: join(tmp, "nope"), to: out })).rejects.toThrow(/not found/);
  });

  it("copies nothing from the export folder", async () => {
    const copy = join(tmp, "copy");
    await cp(FIXTURE, copy, { recursive: true });
    await importExport({ from: copy, to: out, now: NOW });
    expect(await listFiles(copy)).toEqual(await listFiles(FIXTURE));
  });
});

describe("link-only bullets (lead addition)", () => {
  it("keeps an untagged [[link]] bullet as a Related line, not a fact", async () => {
    const from = await mkdtemp(join(tmpdir(), "cp-links-from-"));
    const to = await mkdtemp(join(tmpdir(), "cp-links-to-"));
    await mkdir(join(from, "topics"));
    await writeFile(join(from, "topics", "sleep.md"), "---\nname: sleep\ndescription: d\n---\n- [stated] Uses Snoozly nightly\n- [[snoozly-pricing]]\n");
    const report = await importExport({ from, to, now: new Date("2026-12-05T00:00:00Z") });
    const out = await readFile(join(to, "topics", "sleep.md"), "utf8");
    expect(out).toContain("Related: [[snoozly-pricing]]");
    expect(out).not.toMatch(/- \[stated\] \[\[snoozly-pricing\]\]/);
    expect(report.factsAdded).toBe(1);
  });
});
