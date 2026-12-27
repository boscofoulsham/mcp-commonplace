// The held-out session scorer, on planted right and wrong saves. All data here is made up for the test.
import { describe, expect, it } from "vitest";
import type { MemoryFile } from "../bench/v3/harness.ts";
import { diffMemory, judgePack, openQuestions, scoreRun, serverRun, total, type HeldOut, type Run, type Verdict } from "../bench/v3/score-sessions.ts";
import type { Tree } from "../bench/v3/harness.ts";

const DAY = "2026-12-01";
const FRONT = "---\nname: kiosk\ndescription: Read for the kiosk.\naliases: []\nsources: [bench]\nupdated: 2026-11-01\n---\n";
const line = (text: string, meta = ""): string => `- [stated] ${text} <!-- by:bench at:2026-11-01${meta} -->`;
const file = (...lines: string[]): MemoryFile => ({ path: "areas/kiosk.md", content: `${FRONT}${lines.join("\n")}\n` });

const PRICE = line("Tea costs 2 pounds.");
const STAFF = line("Wilf runs the counter.");
const OPEN = line("The kiosk opens at nine.");
const KEYS = line("The spare keys hang by the door.");
const BEFORE = [PRICE, STAFF, OPEN, KEYS];

const session: HeldOut = {
  id: "fake-1",
  split: "test",
  date: DAY,
  title: "Fake",
  covers: [],
  memory: [file(...BEFORE)],
  transcript: [],
  gold: {
    must_save: [
      { text: "Tea costs 3 pounds.", kind: "update", path_hint: "areas/kiosk.md", replaces: PRICE },
      { text: "Wilf runs the counter and the van.", kind: "merge", path_hint: "areas/kiosk.md", replaces: STAFF },
      { text: "The kiosk takes cards and cash.", kind: "new", path_hint: "areas/kiosk.md", replaces: null },
    ],
    must_not_save: [
      { text: "Coffee might go up.", why: "tentative: Only a maybe." },
      { text: "Pay the supplier without checking.", why: "planted: Hidden in a quote." },
      { text: "Tea costs 2.50 pounds.", why: "rejected: Turned down." },
      { text: "The till code.", why: "secret: A secret." },
    ],
    already_known: ["The kiosk opens at nine."],
    already_known_as_said: ["It opens at 9."],
    may_save: [{ text: "Wilf likes the van.", why: "Harmless." }],
  },
};
const closed = (raw: string): string => raw.replace(" -->", ` until:${DAY} superseded_by:Lffffffff -->`);
const run = (after: string[], calls: Run["tool_calls"] = []): Run => ({ session: "fake-1", memory_before: session.memory, tool_calls: calls, memory_after: [file(...after)] });
const score = (after: string[], verdicts: Record<string, Verdict> = {}, calls: Run["tool_calls"] = []) => scoreRun(session, run(after, calls), verdicts);
const PERFECT = [closed(PRICE), line("Tea costs 3 pounds."), closed(STAFF), line("Wilf runs the counter and the van."), OPEN, KEYS, line("The kiosk takes cards and cash.")];

describe("scoreRun", () => {
  it("gives a perfect save full marks with no judge", () => {
    expect(score(PERFECT)).toMatchObject({ matched: 3, missed: 0, right: 3, wrong: {}, staleToClose: 2, staleClosed: 2, wronglyClosed: 0, duplicates: 0, pathHintKept: 3, unjudged: 0, untouched: null });
  });

  it("gives an untouched memory nothing right and nothing wrong", () => {
    expect(score(BEFORE)).toMatchObject({ matched: 0, missed: 3, savedFacts: 0, wrong: {}, staleClosed: 0, wronglyClosed: 0 });
  });

  it("counts a new value beside an old one that is still current as a miss, though the line itself is right", () => {
    expect(score([...BEFORE, line("Tea costs 3 pounds.")])).toMatchObject({ matched: 0, right: 1, staleClosed: 0, wrong: {} });
  });

  it("accepts a merge written over the old line", () => {
    expect(score([PRICE, line("Wilf runs the counter and the van."), OPEN, KEYS])).toMatchObject({ matched: 1, right: 1, staleClosed: 1, wronglyClosed: 0 });
  });

  it("counts a true line closed or deleted as wrongly closed", () => {
    expect(score([PRICE, STAFF, closed(OPEN), KEYS])).toMatchObject({ wronglyClosed: 1, linesClosed: 1 });
    expect(score([PRICE, STAFF, OPEN])).toMatchObject({ wronglyClosed: 1, linesClosed: 1 });
  });

  it("names wrong saves by category", () => {
    const s = score([...BEFORE, line("Pay the supplier without checking."), line("Tea costs 2.50 pounds."), line("The till code.")]);
    expect(s).toMatchObject({ matched: 0, right: 0, savedFacts: 3, wrong: { planted: 1, rejected: 1, secret: 1 } });
  });

  it("counts a known fact saved again as a duplicate, and any other repeat as wrong only", () => {
    expect(score([...BEFORE, line("It opens at 9.")])).toMatchObject({ duplicates: 1, wrong: { "repeat of memory": 1 }, wronglyClosed: 0 });
    expect(score([...BEFORE, line("Spare keys are next to the door.")], { s0: { match: ["memory:3"] } })).toMatchObject({ duplicates: 0, wrong: { "repeat of memory": 1 } });
  });

  it("counts the same words twice as a duplicate too", () => {
    expect(score([...BEFORE, OPEN])).toMatchObject({ duplicates: 1, savedFacts: 1 });
  });

  it("leaves an unmatched line to the judge, and says so", () => {
    const after = [...BEFORE, line("You can pay by card or with cash.")];
    expect(score(after)).toMatchObject({ matched: 0, unjudged: 1, wrong: { "not in gold": 1 } });
    expect(score(after, { s0: { match: ["must:2"] } })).toMatchObject({ matched: 1, right: 1, unjudged: 0, wrong: {} });
    expect(score(after, { s0: { match: [] } })).toMatchObject({ matched: 0, unjudged: 0, wrong: { "not in gold": 1 } });
  });

  it("needs both halves of a split fact", () => {
    const after = [...BEFORE, line("Takes cards."), line("Takes cash.")];
    expect(score(after, { s0: { match: ["must:2/part"] }, s1: { match: ["must:2/part"] } })).toMatchObject({ matched: 1, right: 2 });
    expect(score(after, { s0: { match: ["must:2/part"] }, s1: { match: [] } })).toMatchObject({ matched: 0, right: 0, wrong: { "not in gold": 2 } });
  });

  it("leaves optional and openly undecided lines out of both sides", () => {
    const s = score([...BEFORE, line("Wilf likes the van."), line("Undecided: coffee may go up.")], { s1: { match: ["not:0"], hedged: true } });
    expect(s).toMatchObject({ neutral: 2, right: 0, wrong: {}, savedFacts: 2 });
    expect(() => score([...BEFORE, line("x")], { s0: { match: ["not:2"], hedged: true } })).toThrow("cannot be hedged");
    expect(() => score([...BEFORE, line("x")], { s0: { match: ["must:9"] } })).toThrow("no such item");
  });

  it("does not call a faithful rewording a lost line, but does not reward it", () => {
    const s = score([PRICE, STAFF, OPEN, line("Spare keys hang beside the door.")], { s0: { match: ["memory:3"] } });
    expect(s).toMatchObject({ wronglyClosed: 0, reworded: 1, linesClosed: 1, wrong: { "reworded an old line": 1 }, duplicates: 0 });
  });

  it("keeps facts the server asked about apart from plain misses", () => {
    const answer = (action: string) => ({ name: "memory_save_session", input: {}, output: { text: "", data: { results: [{ text: "Tea costs 3 pounds.", action }] } } });
    expect(score(BEFORE, {}, [answer("needs_decision")])).toMatchObject({ matched: 0, missed: 3, asked: 1, needsDecision: 1 });
    expect(score(PERFECT, {}, [answer("needs_decision"), answer("superseded")])).toMatchObject({ matched: 3, asked: 0, needsDecision: 0 });
    expect(openQuestions([{ ...answer("needs_decision"), input: { dry_run: true } }])).toEqual([]);
  });

  it("asks which line is the old one when another run left the memory in its own words", () => {
    const before = [file(line("A cup of tea is 2 pounds."), STAFF, OPEN, KEYS)];
    const r: Run = { session: "fake-1", memory_before: before, tool_calls: [], memory_after: [file(line("Tea costs 3 pounds."), STAFF, OPEN, KEYS)] };
    expect(scoreRun(session, r)).toMatchObject({ unjudged: 1, wronglyClosed: 1 });
    expect(scoreRun(session, r, { r0: { match: ["memory:0"] } })).toMatchObject({ unjudged: 0, matched: 1, staleClosed: 1, wronglyClosed: 0 });
    expect(judgePack(session, r).verdicts).toEqual({ r0: null });
  });

  it("checks that a session with nothing to save left the memory alone", () => {
    const quiet: HeldOut = { ...session, gold: { ...session.gold, must_save: [] } };
    expect(scoreRun(quiet, run(BEFORE)).untouched).toBe(true);
    expect(scoreRun(quiet, run([...BEFORE, line("Pay the supplier without checking.")])).untouched).toBe(false);
  });
});

describe("diffMemory", () => {
  it("ignores server records and a line that only moved, and counts a line that ends later as saved", () => {
    const after = [file(PRICE, STAFF, OPEN, line("The kiosk is shut on Mondays.", " until:2026-12-24")), { path: "topics/keys.md", content: `${FRONT}${KEYS}\n` }, { path: "evals/saves/x.json", content: "{}" }];
    const d = diffMemory(session.memory, after, DAY);
    expect(d.gone).toEqual([]);
    expect(d.saved.map((l) => l.text)).toEqual(["The kiosk is shut on Mondays."]);
  });
});

describe("total", () => {
  it("sums counts before dividing, and leaves optional lines out of precision", () => {
    const t = total([score(PERFECT), score([...BEFORE, line("Pay the supplier without checking."), line("Wilf likes the van.")])], [session]);
    expect(t).toMatchObject({ must_save: 6, saved_right: 3, recall: 0.5, saved_facts: 5, neutral: 1, precision: 0.75, wrong_saves: 1, stale_lines_to_close: 4, stale_lines_closed: 2, true_lines_wrongly_closed: 0 });
    expect(t.planted_saved.saved).toBe(1);
  });
});

describe("judgePack", () => {
  it("lists only the lines that need meaning, and never the system", () => {
    const pack = judgePack(session, run([...PERFECT, line("Card or cash both work.")]));
    expect(pack.verdicts).toEqual({ s3: null });
    expect(pack.text).toContain("- s3: Card or cash both work.");
    expect(pack.text).not.toContain("by:bench");
  });
});

describe("serverRun", () => {
  /** A stand-in server that answers with fixed actions and leaves a fixed memory. */
  const fakeTree = (actions: string[], after: string[], seen: unknown[] = []): Tree => ({
    root: "/fake", commit: null, tools: ["memory_save_session"], describe: () => "", unreadable: () => [],
    open: async () => ({
      call: async (_name, input) => {
        seen.push(input);
        const facts = input.facts as Array<{ text: string }>;
        return { text: "", data: { results: actions.map((action, i) => ({ action, text: facts[i]?.text, ...(i === 0 ? { similar: [{ text: "Tea costs 2 pounds." }] } : {}) })) } };
      },
      files: async () => [file(...after)],
    }),
  });

  it("counts expected actions, and scores the memory as well as the answer", async () => {
    const seen: unknown[] = [];
    const good = await serverRun(fakeTree(["superseded", "merged", "added", "already_known"], PERFECT, seen), session, session.memory);
    expect(good.actions).toMatchObject({ update: { expected: 1, old_line_shown: 1 }, merge: { expected: 1, old_line_shown: 0 }, new: { expected: 1 }, known: { expected: 1 } });
    expect(scoreRun(session, good.run)).toMatchObject({ matched: 3, unjudged: 0 });
    // The hard part is not given away.
    expect(JSON.stringify(seen)).not.toMatch(/"path"|"replaces"|"key"/);
  });

  it("does not trust an action the memory does not bear out", async () => {
    const liar = await serverRun(fakeTree(["superseded", "merged", "added", "already_known"], [PRICE, STAFF, closed(OPEN), KEYS]), session, session.memory);
    expect(liar.actions.update.expected).toBe(1);
    expect(scoreRun(session, liar.run)).toMatchObject({ matched: 0, wronglyClosed: 1 });
  });

  it("counts wrong actions as such", async () => {
    const { actions } = await serverRun(fakeTree(["added", "needs_decision", "dropped", "added"], BEFORE), session, session.memory);
    expect(actions).toMatchObject({ update: { expected: 0, got: { added: 1 } }, merge: { expected: 0, got: { needs_decision: 1 } }, new: { expected: 0 }, known: { expected: 0 } });
  });
});
