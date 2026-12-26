// Session saving on bullets that are more than one line (wrapped text, sub-bullets, text without an indent), and what
// the results say about them: whole bullets, right line numbers, and nothing lost when they are long. Fictional data only.
import { describe, expect, it } from "vitest";
import type { FactResult } from "../src/core/session/plan.ts";
import { runTidy, type TidyDecision } from "../src/core/session/tidy.ts";
import { TOOLS } from "../src/core/tools.ts";
import { LIMITS, type ToolContext } from "../src/core/types.ts";
import { InMemoryStore } from "../src/store/memory.ts";

const PATH = "areas/crumb-lane.md";
const HEAD = "---\nname: Crumb Lane\ndescription: The bakery\naliases: []\nsources: [claude-work]\nupdated: 2026-11-02\n---\n";
const line = (text: string, extra = ""): string => `- [stated] ${text} <!-- by:claude-work at:2026-11-02${extra} -->\n`;

async function setup(body: string, now = "2026-12-09T10:00:00Z") {
  const store = new InMemoryStore();
  await store.seed({ [PATH]: HEAD + body });
  const clock = { now: new Date(now) };
  const ctx: ToolContext = { store, actor: { client: "claude-work", user: "alex" }, now: () => clock.now };
  const call = (name: string, input: Record<string, unknown>) => TOOLS.find((t) => t.name === name)!.handler(ctx, input);
  const save = async (...facts: Array<Record<string, unknown>>) => {
    const r = await call("memory_save_session", { facts: facts.map((f) => ({ tag: "stated", ...f })) });
    return { text: r.text, ...(r.data as { save_id: string | null; results: FactResult[]; open_decisions?: TidyDecision[] }) };
  };
  const body_ = async (): Promise<string> => (await store.get(PATH))!.content.split("---\n").slice(2).join("---\n");
  return { store, clock, call, save, body: body_, tidy: (at = "2026-12-10T03:17:00Z") => runTidy({ store, now: new Date(at) }) };
}

describe("the tidy", () => {
  it.each([
    ["wrapped lines", "- [stated] Crumb Lane gives a 10% discount for more than twenty\n  loaves a week.\n- [stated] Crumb Lane gives a 10% discount for more than twenty\n  tarts for a wedding.\n"],
    ["sub-bullets", "- [stated] Rules for Crumb Lane:\n  - no nuts\n- [stated] Rules for Crumb Lane:\n  - card only\n"],
    ["text without an indent", "- [stated] Crumb Lane opens at 7 am\non weekdays.\n- [stated] Crumb Lane opens at 7 am\non Christmas Eve.\n"],
    ["more text under the first only", "- [stated] Crumb Lane opens at 7 am\n  on weekdays.\n- [stated] Crumb Lane opens at 7 am\n"],
    ["more text under the second only", "- [stated] Crumb Lane opens at 7 am\n- [stated] Crumb Lane opens at 7 am\n  on weekdays.\n"],
  ])("never folds a line with %s", async (_, body) => {
    const t = await setup(body);
    const out = await t.tidy();
    expect(out.status === "done" ? out.plan.folded : []).toEqual([]);
    expect(await t.body()).toBe(body);
  });

  it("still folds two one-line repeats", async () => {
    const t = await setup(`${line("Crumb Lane has two ovens.")}${line("Crumb Lane has two ovens.")}\nNotes:\n`);
    expect(await t.tidy()).toMatchObject({ status: "done", plan: { folded: [{ path: PATH }] } });
  });

  it("lists whole bullets, not first lines", async () => {
    const t = await setup("- [stated] Crumb Lane gives a 10% discount to customers who order\n  loaves every week.\n- [stated] Crumb Lane gives a 10% discount to customers who order\n  tarts for a wedding.\n  - [stated] Not in December.\n");
    const out = await t.tidy();
    if (out.status !== "done") throw new Error(out.why);
    const texts = out.plan.decisions[0]!.lines.map((l) => l.text);
    expect(texts).toContain("Crumb Lane gives a 10% discount to customers who order loaves every week.");
    expect(texts).toContain("Crumb Lane gives a 10% discount to customers who order tarts for a wedding.\n- [stated] Not in December.");
  });
});

describe("replacing a line that has more below it", () => {
  const facts = { text: "Crumb Lane closes on Tuesdays.", replaces: "Crumb Lane closes on Mondays," };

  it.each([
    ["wrapped lines", "  except in December.\n", ""],
    ["sub-bullets", "  - [stated] Not in December.\n    - [stated] Nor on Easter Monday.\n", ""],
    ["an unindented label", "", "Suppliers:\n- [stated] Crumb Lane buys flour from Shipley Mill.\n"],
    ["wrapped lines, then a label", "  except in December.\n", "\nSuppliers:\n- [stated] Crumb Lane buys flour from Shipley Mill.\n"],
  ])("puts the new line after %s and before what is not its own", async (_, own, after) => {
    const before = `- [stated] Crumb Lane closes on Mondays,\n${own}${after}`;
    const t = await setup(before);
    const out = await t.save(facts);
    expect(out.results[0]!.action).toBe("superseded");
    const lines = (await t.body()).split("\n");
    const own_ = own.split("\n").length - 1;
    expect(lines.slice(1, 1 + own_).join("\n")).toBe(own.trimEnd());
    expect(lines[1 + own_]).toContain("Crumb Lane closes on Tuesdays.");
    expect(lines.slice(2 + own_).join("\n")).toBe(after);
    // The same call again writes nothing, also with text below the new line.
    expect((await t.save(facts)).save_id).toBeNull();
    await t.call("memory_undo", { save_id: out.save_id });
    expect(await t.body()).toBe(before);
  });

  it("quotes the whole bullet in results, similar lines and options", async () => {
    const t = await setup("- [stated] Crumb Lane closes on Mondays,\n  except in December. <!-- by:x at:2026-11-02 -->\n");
    const whole = "Crumb Lane closes on Mondays, except in December.";
    const added = await t.save({ text: "Crumb Lane closes on Sundays." });
    expect(added.results[0]!.similar![0]!.text).toBe(whole);
    expect(added.text).toContain(`"${whole}"`);
    const asked = await t.save({ text: "Crumb Lane closes on Tuesdays.", tag: "inferred", replaces: "Crumb Lane closes on Mondays," });
    expect(asked.results[0]).toMatchObject({ action: "needs_decision", existing: { text: whole }, candidates: [{ text: whole }] });
    expect(asked.results[0]!.next![0]!.when).toContain(whole);
    const done = await t.save({ text: "Crumb Lane closes on Tuesdays.", replaces: whole });
    expect(done.results[0]).toMatchObject({ action: "superseded", existing: { text: whole } });
  });

  it("shows text without an indent apart, since it may be the end of the sentence or a label", async () => {
    const t = await setup("- [stated] Crumb Lane opens at 7 am\non weekdays only.\n");
    const out = await t.save({ text: "Crumb Lane opens at 6 am.", replaces: "Crumb Lane opens at 7 am" });
    expect(out.results[0]!.existing).toMatchObject({ text: "Crumb Lane opens at 7 am", text_below: "on weekdays only." });
    expect(out.text).toContain('directly below it: "on weekdays only."');
  });

  it("does not take the first line of a wrapped fact for the same fact", async () => {
    const t = await setup("- [stated] Crumb Lane opens at 7 am\n  on weekdays only.\n");
    expect((await t.save({ text: "Crumb Lane opens at 7 am on weekdays only." })).results[0]!.action).toBe("already_known");
    expect((await t.save({ text: "Crumb Lane opens at 7 am." })).results[0]!.action).toBe("added");
  });
});

describe("what a result says", () => {
  it("tells how to replace a line without a tag, and does not offer the call that fails", async () => {
    const t = await setup("- Crumb Lane sells rye bread for £3.\n");
    const first = await t.save({ text: "Crumb Lane sells rye bread for £4." });
    const id = first.results[0]!.similar![0]!.id;
    for (const text of ["Crumb Lane sells rye bread for £4.", "Crumb Lane sells rye bread for £5."]) {
      const asked = (await t.save({ text, replaces: id })).results[0]!;
      expect(asked.action).toBe("needs_decision");
      expect(asked.reason).toMatch(/no \[stated\], \[observed\] or \[inferred\] tag.*memory_str_replace.*then call again/);
      expect((asked.next ?? []).some((n) => n.send.replaces === id)).toBe(false);
    }
    const file = (await t.store.get(PATH))!;
    await t.call("memory_str_replace", { path: PATH, old: "- Crumb Lane sells rye bread for £3.", new: "- [stated] Crumb Lane sells rye bread for £3.", version: file.version });
    expect((await t.save({ text: "Crumb Lane sells rye bread for £4.", replaces: id })).results[0]!.action).toBe("superseded");
  });

  it("keeps open decisions when the month changes", async () => {
    const t = await setup(line("Crumb Lane launches its stall on 3 March 2027.") + line("Crumb Lane launches its stall on 14 April 2027."));
    expect((await t.tidy("2026-12-31T03:17:00Z")).status).toBe("done");
    t.clock.now = new Date("2027-01-01T10:00:00Z");
    const open = await t.save({ text: "Crumb Lane launches its stall on 3 March 2027." });
    expect(open.open_decisions).toHaveLength(1);
    await t.save({ text: "Crumb Lane launches its stall on 3 March 2027.", replaces: "none" });
    expect((await t.save({ text: "Crumb Lane launches its stall on 3 March 2027." })).open_decisions).toBeUndefined();
  });

  it("gives the line numbers as they are after the whole save", async () => {
    const t = await setup(line("Crumb Lane opens at 7 am.") + line("Crumb Lane has two ovens."));
    const out = await t.save({ text: "Crumb Lane has two ovens." }, { text: "Crumb Lane has one oven.", tag: "inferred", replaces: "Crumb Lane has two ovens." }, { text: "Crumb Lane opens at 6 am.", replaces: "Crumb Lane opens at 7 am." });
    const lines = (await t.store.get(PATH))!.content.split("\n");
    const at = lines.findIndex((l) => l.includes("two ovens")) + 1;
    expect(out.results[0]!.existing!.line).toBe(at);
    expect(out.results[1]).toMatchObject({ existing: { line: at }, candidates: [{ line: at }] });
  });

  it("shortens quoted lines before anything else, and never drops a fact's result", async () => {
    const t = await setup(["one", "two", "three"].map((n) => line(`${n} ${"lease word ".repeat(150)}`)).join(""));
    const facts = Array.from({ length: 50 }, (_, i) => ({ text: `Unit${i} lease word is settled.`, path: PATH }));
    const out = await t.save(...facts);
    expect(out.text.length).toBeLessThanOrEqual(LIMITS.maxResultChars);
    expect(out.text).toContain("Quoted lines are shortened to fit");
    expect(out.text).not.toContain("[truncated");
    for (const f of facts) expect(out.text).toContain(`- Added: ${f.text} [${PATH} `);
    expect(out.results[0]!.similar![0]!.text.length).toBeGreaterThan(1500);
    const long = await t.save(...Array.from({ length: 50 }, (_, i) => ({ text: `Nook${i} ${"flour store ".repeat(140)}` })));
    expect(long.text.length).toBeLessThanOrEqual(LIMITS.maxResultChars);
    for (let i = 0; i < 50; i++) expect(long.text).toContain(`- Needs your decision: Nook${i} `);
  });
});
