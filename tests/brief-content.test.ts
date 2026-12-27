// What a brief shows and how it is labelled: the cases of bench/brief-dev/problems.ts, and the
// reader of the day a log line starts with. Fictional data only.
import { describe, expect, it } from "vitest";
import { answer, CASES, PROBLEMS } from "../bench/brief-dev/problems.ts";
import { leadTime } from "../src/core/brief/log-time.ts";

describe.each(Object.entries(PROBLEMS))("problem %s: %s", (n) => {
  it.each(CASES.filter((c) => c.problem === Number(n)).map((c) => [c.id, c] as const))("%s", async (_, c) => {
    const a = await answer(c);
    expect(c.checks.filter((k) => !k.ok(a)).map((k) => k.what)).toEqual([]);
    expect((await answer(c)).json).toBe(a.json);
  });
});

it.each([
  ["2026-12-26 09:05 Started.", "2026-12-26", "09:05"],
  ["2026-12-26: started.", "2026-12-26", ""],
  ["9 Dec 2026 8:15: called.", "2026-12-09", "08:15"],
  ["As of 5 December 2026: live.", "2026-12-05", ""],
  ["Late Nov 2026: unsure.", "2026-11-01", ""],
  ["Change 12 went live at 2026-12-26T09:05:11Z.", "2026-12-26", "09:05"],
])("reads when a log line was written: %s", (text, day, time) => expect(leadTime(text)).toEqual({ day, time }));

it.each(["The fair is on 2026-12-26.", "Order 12 bags.", "31 Nov 2026: no such day."])("finds no time of writing in: %s", (text) => expect(leadTime(text)).toBeNull());

/** Whatever the log is called, however long it is, and whatever else is asked: where things stand is its newest line. */
describe("the newest line of a log that fits the task", () => {
  const line = (text: string, at: string): string => `- [observed] ${text} <!-- by:a at:${at} -->`;
  const file = (name: string, lines: string[]): string => `---\nname: ${name}\ndescription: ${name}\nupdated: 2026-12-26\n---\n${lines.join("\n")}\n`;
  const log = (what: string, n: number, down = false): string[] => {
    const lines = Array.from({ length: n }, (_, i) => {
      const when = new Date(Date.UTC(2026, 11, 24, 12) - (n - i) * 3 * 3_600_000).toISOString();
      return line(`${when.slice(0, 10)} ${when.slice(11, 16)} ${what} step ${i}: fitted part ${i} of the ${what}.`, when.slice(0, 10));
    });
    return down ? lines.reverse() : lines;
  };
  const others = Object.fromEntries(
    ["rent", "van", "stall", "glaze", "tax", "garden"].map((w) => [`areas/${w}.md`, file(w, Array.from({ length: 12 }, (_, i) => line(`The ${w} was checked, round ${i}, and the build of the ${w} is fine for the next ${i + 2} weeks.`, "2026-11-02")))]),
  );
  const rules = file("Preferences", Array.from({ length: 12 }, (_, i) => `- [stated] Never ship item ${i} without asking Maya. <!-- by:a at:2026-06-01 -->`));
  const also = ["rent and tax for the stall", "check the van", "glaze for the garden", "the build of the stall", "weeks until the next round"];

  it.each([
    ["areas/kiln-log.md", 10],
    ["areas/kiln.md", 50],
    ["projects/kiln/topics/progress-december.md", 400],
    ["topics/status-kiln-2026.md", 2000],
  ])("is shown from %s with %i lines, at every budget", async (path, n) => {
    for (const down of [false, true]) {
      const files = { ...others, "preferences.md": rules, [path]: file("Kiln", log("kiln", n, down)) };
      for (const max_tokens of [500, 700, 1000, 1500, 2000, 12_000]) {
        for (const input of [{ task: "Continue the kiln" }, { task: "What happened to the kiln?", also }, { task: "Plan the week", also: [...also.slice(1), "the kiln"] }]) {
          const a = await answer({ files, input: { ...input, max_tokens } });
          const steps = [...a.text.matchAll(/^- 20\S+ \S+ kiln step (\d+):/gm)].map((m) => Number(m[1]));
          expect(steps[0], `${JSON.stringify(input)} at ${max_tokens}`).toBe(n - 1);
          expect(steps).toEqual([...steps].sort((x, y) => y - x));
          expect(a.tokens).toBeLessThanOrEqual(max_tokens);
        }
      }
    }
  }, 30_000); // 36 briefs a case: about 2 s for 2,000 lines, more on a busy machine

  const many = Object.fromEntries(["kiln", "canoe", "roof", "fence", "piano", "cellar"].map((w) => [`areas/${w}.md`, file(w, log(w, 12))]));

  it("names the newest lines there is no room for first, and counts none of them", async () => {
    const long = Object.fromEntries(Object.entries(many).map(([p, text]) => [p, text.replaceAll("fitted part", `${"measured it twice and wrote down each number, then ".repeat(5)}fitted part`)]));
    const words = Object.keys(many).map((p) => /\/(\w+)/.exec(p)![1]!);
    for (const max_tokens of [500, 550, 600, 700, 1000]) {
      const a = await answer({ files: { ...others, ...long, "preferences.md": rules }, input: { task: "Plan my week", also: words.slice(1).map((w) => `the ${w}`), max_tokens } });
      const [shown, left] = a.text.split("## Left out") as [string, string | undefined];
      const missing = words.slice(1).filter((w) => !shown.includes(`${w} step 11:`));
      if (max_tokens === 500) expect(missing.length).toBeGreaterThan(1);
      for (const w of missing) expect(left!.split("\n")[1], `${w} at ${max_tokens}`).toContain(`areas/${w}.md:17`);
    }
  });

  it.each([500, 520, 550, 600])("names the newest lines of many logs with long lines at %i tokens, rather than count them", async (max_tokens) => {
    const words = ["kiln", "canoe", "roof", "fence", "piano", "cellar", "attic", "pond", "shed", "gate", "stove"];
    const path = (w: string): string => `projects/boat-house/topics/progress-of-the-${w}-this-winter.md`;
    const files = Object.fromEntries(words.map((w) => [path(w), file(w, log(w, 12).map((l) => l.replace("fitted", `${"measured twice, then wrote the number down, ".repeat(w === "kiln" ? 11 : 6)}fitted`)))]));
    const also = [words.slice(1, 4), words.slice(4, 7), words.slice(7, 9), words.slice(9)].map((w) => w.join(" and "));
    const a = await answer({ files: { ...others, ...files, "preferences.md": rules }, input: { task: "Plan the week with the kiln", also, project: "boat house", max_tokens } });
    const wanted = words.filter((w) => a.text.includes(`${path(w)}:17`));
    const counted = /(\d+) more lines? in/.exec(a.text)?.[1];
    expect(wanted.length, `${wanted.join(" ")}, counted ${counted}`).toBeGreaterThanOrEqual(8);
    expect(a.tokens).toBeLessThanOrEqual(max_tokens);
  });

  it.each([600, 1000, 1500])("keeps the standing facts of a file that is half facts, half dated notes, at %i tokens", async (max_tokens) => {
    const facts = ["The greenhouse glass is 4 mm thick.", "The greenhouse door opens inward.", "The greenhouse heater runs on gas.", "The greenhouse stands behind the shed.", "The greenhouse bench holds forty pots.", "The greenhouse roof vent is broken."];
    const notes = Array.from({ length: 12 }, (_, i) => line(`2026-12-${i + 10} Moved the receipts to folder ${i}, sorted the inbox, renamed the scans and filed the paper copies in the drawer by date.`, `2026-12-${i + 10}`));
    const files = { ...others, "preferences.md": rules, "areas/greenhouse.md": file("Greenhouse", [...facts.map((f) => line(f, "2026-05-02")), ...notes]) };
    const a = await answer({ files, input: { task: "Continue the greenhouse", max_tokens } });
    expect(a.text).toContain("## Latest in areas/greenhouse.md\n- 2026-12-21 Moved the receipts to folder 11,");
    for (const f of facts) expect(a.text).toContain(f);
  });

  it("takes the log the task names before one that only another phrasing names", async () => {
    const a = await answer({ files: { ...many, "areas/piano-lid.md": file("Piano lid", log("lid", 12)) }, input: { task: "Continue the kiln", also: ["piano lid", "canoe"], max_tokens: 500 } });
    expect(a.text).toContain("## Latest in areas/kiln.md\n- 2026-12-24 09:00 kiln step 11:");
    expect(a.text).toContain("lid step 11:");
  });

  it("does not take a day that is still ahead for the newest entry", async () => {
    const lines = ["- 2027-02-01 10:00 Kiln party.", ...log("kiln", 12)];
    const a = await answer({ files: { "areas/kiln.md": file("Kiln", lines) }, input: { task: "Continue the kiln", max_tokens: 500 } });
    expect(a.text).toMatch(/## Latest in areas\/kiln\.md\n- 2026-12-24 09:00 kiln step 11:/);
  });
});
