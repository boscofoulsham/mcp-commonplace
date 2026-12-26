// The memory_brief dev tasks and their scorer (bench/brief-dev). The floors sit below the measured
// numbers in docs/brief.md, so they catch a real loss rather than a one-fact wobble.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BENCH_NOW } from "../bench/env.ts";
import { loadDevTasks, scoreText, totals, type DevTask } from "../bench/brief-dev/score.ts";
import { snapshotFromDir } from "../src/cli/brief.ts";
import { buildMemoryBrief } from "../src/core/brief/index.ts";
import { UpdateFinder, passedDate } from "../src/core/brief/updates.ts";
import { lineIndex } from "../src/core/brief/lines.ts";
import { buildCorpus, filterCorpus } from "../src/core/retrieval/index.ts";
import type { Snapshot } from "../src/core/types.ts";

const at = (p: string): string => fileURLToPath(new URL(`../bench/${p}`, import.meta.url));
const snapshot = await snapshotFromDir(at("corpus"));
const docs = buildCorpus(snapshot, BENCH_NOW);

describe("dev tasks", () => {
  it.each([
    ["tasks.json", 0.7, 0.8],
    ["fresh.json", 0.8, 0.87],
  ])("%s keeps its recall and stays in budget", async (file, floor, floorAlso) => {
    const tasks = await loadDevTasks(at(`brief-dev/${file}`), docs);
    const score = async (also: boolean) =>
      totals(await Promise.all(tasks.map(async (t) => scoreText(t, (await buildMemoryBrief(snapshot, { task: t.task, maxTokens: 2000, also: (also && t.also) || [] }, { now: BENCH_NOW })).brief))));
    const alone = await score(false);
    const withAlso = await score(true);
    expect(alone.recall).toBeGreaterThanOrEqual(floor);
    expect(withAlso.recall).toBeGreaterThanOrEqual(floorAlso);
    expect(Math.max(alone.meanTokens, withAlso.meanTokens)).toBeLessThanOrEqual(2000);
    expect(Math.max(alone.staleShown, withAlso.staleShown)).toBeLessThanOrEqual(3);
  });

  it("the scorer counts a stale line only when nothing marks it as old", () => {
    const task: DevTask = { id: "t", task: "t", needed: [{ path: "a", contains: "new value" }], stale: [{ path: "a", contains: "old value" }] };
    expect(scoreText(task, "the new value\nthe old value")).toMatchObject({ found: 1, staleShown: ["old value"] });
    expect(scoreText(task, "  - older: the old value")).toMatchObject({ found: 0, missing: ["new value"], staleShown: [] });
    expect(scoreText(task, "3| the old value  [not current on 2026-12-01: ended]").staleShown).toEqual([]);
  });
});

/** Whether the second line, dated later, is taken as an update of the first. */
function replaced(older: string, newer: string, extra = ""): boolean {
  const content = `---\nname: notes\n---\n- [stated] ${older} <!-- by:a at:2026-01-01 -->\n- [stated] ${newer} <!-- by:a at:2026-06-01 -->\n${extra}`;
  const snap: Snapshot = { head: "h", files: [{ path: "areas/notes.md", content, version: "v" }] };
  const index = lineIndex(filterCorpus(buildCorpus(snap, BENCH_NOW), { now: BENCH_NOW }));
  const [a, b] = [...index.prepared.keys()];
  return new UpdateFinder(index).score(a!, b!) > 0;
}

describe("old and new values of one thing", () => {
  it.each([
    ["The standup is at 09:45 every weekday.", "The standup moved to 10:00 every weekday."],
    ["The annual plan is £34.99 per year.", "The annual plan is £49.99 per year since April."],
    ["Mara Example reports to Alex.", "Mara reports to Ruth."],
    ["Brightline is leading the kitchen refit.", "Harrow is leading the kitchen refit."],
    ["Jonah works two days a week for Snoozly.", "Jonah now works three days a week for Snoozly."],
  ])("pairs %s | %s", (a, b) => expect(replaced(a, b)).toBe(true));

  it.each([
    ["The annual plan is £34.99 per year.", "The plan is £4.99 per month."],
    ["Wave 1 added 12 stores.", "Wave 2 added 28 stores."],
    ["Sleep Coach costs £8.99 per month.", "Premium costs £5.99 per month."],
    ["Tom Reyes joined on 17 February 2025.", "Lena Fischer joined on 24 March 2025."],
    ["The hotel cap is 150 pounds a night.", "The hotel cap is 150 pounds a night in Leeds too."],
    ["The Leeds shop rent is 900 pounds a month.", "The Hull shop rent is 700 pounds a month."],
    ["Priya owns the security policy.", "Ruth owns the leave policy."],
  ])("does not pair %s | %s", (a, b) => expect(replaced(a, b)).toBe(false));

  it("reads a passed date only from a plan", () => {
    expect(passedDate("The pilot runs until 31 October 2026.", "2026-12-01")).toBe("2026-10-31");
    expect(passedDate("The target close is December 2026.", "2026-12-01")).toBeNull();
    expect(passedDate("The app was called Dozey until September 2026.", "2026-12-01")).toBeNull();
    expect(passedDate("Snoozly raised its price in October 2026.", "2026-12-01")).toBeNull();
  });
});
