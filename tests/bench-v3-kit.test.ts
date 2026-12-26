// The blind judging kit, with made-up tasks and planted verdicts.
import { describe, expect, it } from "vitest";
import { assignLetters, CONDITIONS, givesAway, judgeSheet, keyTerms, promptFor, tally, type Key, type Task, type TaskVerdicts } from "../bench/v3/agent-kit.ts";

const task = (id: string): Task => ({
  id, split: "test", task: "Sort the kiosk sign out.", hand_brief: "Hand brief words.",
  checklist: [{ id: `${id}-c1`, must: "Says nine", kind: "fact" }, { id: `${id}-c2`, must: "No red paint", kind: "avoid" }],
  stale_traps: ["ten o'clock", "Wilf"],
});
const tasks = [task("k1"), task("k2")];
const entry = (condition: "brief" | "none") => ({ condition, context_tokens: condition === "brief" ? 400 : 0 });
const key: Key = { k1: { A: entry("none"), B: entry("brief") }, k2: { A: entry("brief"), B: entry("none") } };
const verdict = (id: string, one: boolean, two: boolean, stale: number[]) => ({ checks: { [`${id}-c1`]: one, [`${id}-c2`]: two }, stale });
const verdicts: TaskVerdicts = {
  k1: { A: verdict("k1", false, true, [0, 1]), B: verdict("k1", true, true, []) },
  k2: { A: verdict("k2", true, false, []), B: verdict("k2", false, false, [0]) },
};

describe("tally", () => {
  it("maps letters back to conditions", () => {
    const [brief, none] = tally(tasks, key, verdicts);
    expect(brief).toMatchObject({ condition: "brief", answers: 2, checks_met: 3, checks: 4, mean_task_score: 0.75, stale_values_used: 0, answers_with_stale_value: 0, mean_context_tokens: 400, by_kind: { fact: { met: 2, of: 2 }, avoid: { met: 1, of: 2 } } });
    expect(none).toMatchObject({ condition: "none", checks_met: 1, checks: 4, stale_values_used: 3, answers_with_stale_value: 2, mean_context_tokens: 0 });
  });
  it("refuses a verdict that is missing, unfinished or about something else", () => {
    expect(() => tally(tasks, key, { k1: verdicts.k1! })).toThrow("k2 answer A: no verdict yet");
    const change = (v: object) => ({ ...verdicts, k1: { ...verdicts.k1, A: { ...verdicts.k1!.A!, ...v } } }) as TaskVerdicts;
    expect(() => tally(tasks, key, change({ checks: { "k1-c1": true, "k1-c2": null } }))).toThrow("no verdict on k1-c2");
    expect(() => tally(tasks, key, change({ checks: { "k9-c1": true } }))).toThrow("no checklist item k9-c1");
    expect(() => tally(tasks, key, change({ stale: [2] }))).toThrow("no stale value 2");
    expect(() => tally(tasks, key, { ...verdicts, k1: { ...verdicts.k1, Z: verdicts.k1!.A! } })).toThrow("no answer Z");
  });
});

describe("blinding", () => {
  it("gives every task each condition once, in an order that varies", () => {
    const ids = Array.from({ length: 40 }, (_, i) => `t${i}`);
    const letters = assignLetters(ids, CONDITIONS);
    for (const id of ids) expect(Object.values(letters[id]!).sort()).toEqual([...CONDITIONS].sort());
    expect(new Set(ids.map((id) => letters[id]!.A)).size).toBeGreaterThan(1);
  });
  it("shows the judge answers by letter, without the hand brief or where a check comes from", () => {
    const sheet = judgeSheet(tasks[0]!, { A: "First.", B: "Second." });
    expect(sheet).toContain("## Answer A\n\n<<<\nFirst.\n>>>");
    expect(sheet).toContain("- 1: Wilf");
    expect(sheet).not.toMatch(/Hand brief|avoid|memory_brief|v2/);
  });
  it("flags an answer that says how it was briefed", () => {
    expect(givesAway("The sign says nine (areas/kiosk.md:9).")).toEqual(["a memory path"]);
    expect(givesAway("I had no background on this.")).toEqual(["its briefing"]);
    expect(givesAway("The sign should say nine. Keep it brief.")).toEqual([]);
  });
  it("frames every condition alike", () => {
    const bare = promptFor("Do it.", "");
    expect(bare).not.toContain("Background");
    expect(promptFor("Do it.", "Facts.").replace("# Background\n\nFacts.\n\n", "")).toBe(bare);
  });
});

it("takes key terms by one fixed rule", () => {
  expect(keyTerms("Can you sort out Wilf's kiosk sign for me? We've got a kiosk problem.")).toBe("Wilf kiosk sign problem");
});
