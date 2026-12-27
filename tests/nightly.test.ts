// The nightly tidy: what it folds, what it only lists, when it stays away, and its undo. Fictional data only.
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMemoryFile } from "../src/core/format.ts";
import { KEEP_PATH, lastEntry, runTidy, tidyLogPath } from "../src/core/session/tidy.ts";
import { TOOLS } from "../src/core/tools.ts";
import type { ToolContext } from "../src/core/types.ts";
import { InMemoryStore } from "../src/store/memory.ts";
import { nightly } from "../src/worker/nightly.ts";

const NIGHT = new Date("2026-12-10T03:17:00Z");
const head = (name: string): string => `---\nname: ${name}\ndescription: About ${name}\nupdated: 2026-11-02\n---\n`;
const line = (tag: string, text: string, at: string, more = ""): string => `- [${tag}] ${text} <!-- by:x at:${at}${more} -->\n`;

const SEED: Record<string, string> = {
  "areas/snoozly.md":
    head("Snoozly") +
    line("stated", "Snoozly costs 4 pounds a month.", "2026-11-02", " key:snoozly.price") +
    line("inferred", "Snoozly costs 4 pounds a month", "2026-11-20") +
    line("stated", "Snoozly launches on 3 March 2027.", "2026-11-02") +
    line("stated", "Snoozly launches on 14 April 2027.", "2026-12-01") +
    line("stated", "Snoozly has 40 beta testers.", "2026-11-02", " key:snoozly.testers") +
    line("stated", "Snoozly has 55 beta testers.", "2026-11-09", " key:snoozly.testers"),
  "topics/pricing.md": head("Pricing") + line("inferred", "Snoozly costs 4  pounds a month.", "2026-10-01") + line("stated", "The app is free for students.", "2026-10-01"),
  "topics/plans.md": head("Plans") + line("stated", "The app is free for students.", "2026-10-02"),
};

async function setup(seed = SEED) {
  const store = new InMemoryStore();
  await store.seed(seed);
  const all = async () => Object.fromEntries((await store.snapshot()).files.map((f) => [f.path, f.content]));
  const ctx: ToolContext = { store, actor: { client: "claude-work", user: "alex" }, now: () => NIGHT };
  const undo = (save_id: string) => TOOLS.find((t) => t.name === "memory_undo")!.handler(ctx, { save_id });
  return { store, all, ctx, undo };
}

afterEach(() => vi.restoreAllMocks());

describe("runTidy", () => {
  it("folds repeats into the strongest line and only lists what disagrees", async () => {
    const t = await setup();
    const out = await runTidy({ store: t.store, now: NIGHT });
    if (out.status !== "done") throw new Error(out.why);
    expect(out.plan.folded.map((f) => f.path).sort()).toEqual(["areas/snoozly.md"]);
    // The same words in topics/pricing.md are only listed.
    expect(out.plan.decisions.map((d) => d.kind).sort()).toEqual(["same_key", "similar", "similar", "similar"]);
    expect(t.store.commits).toHaveLength(1);
    const after = await t.all();
    const facts = Object.values(after).flatMap((c) => parseMemoryFile(c).facts);
    const before = Object.values(SEED).flatMap((c) => parseMemoryFile(c).facts);
    expect(facts.map((f) => f.text).sort()).toEqual(before.map((f) => f.text).sort());
    const kept = facts.find((f) => f.key === "snoozly.price")!;
    expect(kept.until).toBeUndefined();
    for (const f of facts.filter((x) => x.until)) expect(f).toMatchObject({ until: "2026-12-10", supersededBy: kept.id });
    // "The app is free for students." means nothing without its file, so the two stay.
    expect(facts.filter((f) => f.text.startsWith("The app is free") && !f.until)).toHaveLength(2);
    const entry = lastEntry((await t.store.get(tidyLogPath(NIGHT)))!.content)!;
    expect(entry).toMatchObject({ save_id: out.save_id, more: false });
  });

  it("writes nothing on the next night, and shows open decisions to the next save", async () => {
    const t = await setup();
    await runTidy({ store: t.store, now: NIGHT });
    expect(await runTidy({ store: t.store, now: new Date("2026-12-11T03:17:00Z") })).toEqual({ status: "skipped", why: "nothing to tidy" });
    expect(t.store.commits).toHaveLength(1);
    const save = TOOLS.find((x) => x.name === "memory_save_session")!;
    const out = await save.handler(t.ctx, { facts: [{ text: "Snoozly has a web app.", tag: "stated" }] });
    expect(out.data!.open_decisions).toHaveLength(4);
    expect(out.text).toContain("They are only candidates");
  });

  it("folds only lines that say exactly the same", async () => {
    const texts = ["Snoozly supports C++ plugins.", "Snoozly supports C# plugins.", "Tideglow is a competitor.", "Tideglow has a competitor.", "Snoozly supports iOS and Android.", "Snoozly supports iOS or Android.", "Snoozly costs 4 pounds a month.", "Snoozly costs £4 PER month", "snoozly costs 4 pounds a month"];
    const t = await setup({ "areas/snoozly.md": head("Snoozly") + texts.map((x) => line("stated", x, "2026-11-02")).join("") });
    const out = await runTidy({ store: t.store, now: NIGHT });
    if (out.status !== "done") throw new Error(out.why);
    const closed = parseMemoryFile((await t.all())["areas/snoozly.md"]!).facts.filter((f) => f.until);
    expect(closed.map((f) => f.text)).toEqual(["snoozly costs 4 pounds a month"]);
  });

  it.each([
    ["Snoozly launches on 3 March 2027.", "Snoozly launches on 5 May 2027."],
    ["Snoozly uses Stripe for payments.", "Snoozly uses Paddle for payments."],
    ["Snoozly no longer supports Android.", "Snoozly supports Android."],
    ["The database for Snoozly is Postgres.", "The database for Snoozly is MySQL."],
    ["Snoozly's payments go through Stripe.", "Snoozly's payments go through Paddle."],
    ["Snoozly's servers run on Fly.", "Snoozly's servers run on AWS."],
    ["Snoozly stores data in Postgres.", "Snoozly stores data in MySQL."],
    ["Snoozly deploys with GitHub Actions.", "Snoozly deploys with CircleCI."],
    ["Priya Example runs marketing at Snoozly.", "Dana Wray runs marketing at Snoozly."],
    ["The user works at Tideglow.", "The user previously worked at Tideglow."],
    ["The user prefers dark mode.", "The user strongly prefers light mode."],
  ])("lists similar lines as candidates, once: %s / %s", async (a, b) => {
    const t = await setup({ "areas/snoozly.md": head("Snoozly") + line("stated", a, "2026-11-02") + line("stated", "Snoozly has a web app.", "2026-11-02") + line("stated", b, "2026-11-03") });
    const out = await runTidy({ store: t.store, now: NIGHT });
    if (out.status !== "done") throw new Error(out.why);
    expect(out.plan.folded).toEqual([]);
    expect(out.plan.decisions.map((d) => d.lines.map((l) => l.text).sort())).toEqual([[a, b].sort()]);
  });

  it("does not list two lines again once an agent said both are true", async () => {
    const [a, b] = ["Snoozly has a plan at 4 pounds a month.", "Snoozly has a plan at 9 pounds a month."];
    const t = await setup({ "areas/snoozly.md": head("Snoozly") + line("stated", a, "2026-11-02") + line("stated", b, "2026-11-03") });
    const tidy = async (day: string) => runTidy({ store: t.store, now: new Date(`${day}T03:17:00Z`) });
    expect(await tidy("2026-12-10")).toMatchObject({ status: "done", plan: { decisions: [{ kind: "similar", why: expect.stringContaining("only candidates") as string }] } });
    const save = async (facts: unknown[]) => (await TOOLS.find((x) => x.name === "memory_save_session")!.handler(t.ctx, { facts })).data!;
    expect((await save([{ text: "Snoozly has a web app.", tag: "stated" }])).open_decisions).toHaveLength(1);
    const answered = await save([{ text: a, tag: "stated", replaces: "none" }]);
    expect(answered).toMatchObject({ save_id: null, undo: null, results: [{ action: "already_known" }] });
    expect(answered.commit).not.toBeNull();
    expect(answered).not.toHaveProperty("open_decisions");
    expect((await save([{ text: a, tag: "stated", replaces: "none" }])).commit).toBeNull();
    expect(await save([{ text: "Tideglow opened in Leeds.", tag: "stated", path: "topics/plans.md" }])).not.toHaveProperty("open_decisions");
    expect(await tidy("2026-12-11")).toEqual({ status: "skipped", why: "nothing to tidy" });
    // The pair is settled, not the lines: a third plan is a new question.
    await save([{ text: "Snoozly has a plan at 20 pounds a month.", tag: "stated", replaces: "none" }]);
    expect(await tidy("2026-12-12")).toEqual({ status: "skipped", why: "nothing to tidy" });
    await t.store.seed({ "areas/snoozly.md": `${(await t.all())["areas/snoozly.md"]!}${line("stated", "Snoozly has a plan at 30 pounds a month.", "2026-12-12")}` });
    expect(await tidy("2026-12-13")).toMatchObject({ status: "done", plan: { folded: [], decisions: [{}, {}, {}] } });
  });

  it("makes at most maxEdits edits and carries on the next night", async () => {
    const lines = Array.from({ length: 5 }, (_, i) => line("stated", `Snoozly has a room called Dune ${"ABCDE"[i]}x.`, "2026-11-02") + line("stated", `Snoozly has a room called Dune ${"ABCDE"[i]}x.`, "2026-11-03")).join("");
    const t = await setup({ "areas/snoozly.md": head("Snoozly") + lines });
    const counts: number[] = [];
    for (let i = 0; i < 4; i++) {
      const out = await runTidy({ store: t.store, now: NIGHT, maxEdits: 2 });
      counts.push(out.status === "done" ? out.plan.folded.length : 0);
    }
    expect(counts).toEqual([2, 2, 1, 0]);
  });

  it("undoes to the same bytes and does not fold those lines again", async () => {
    const t = await setup();
    const out = await runTidy({ store: t.store, now: NIGHT });
    if (out.status !== "done") throw new Error(out.why);
    await t.undo(out.save_id!);
    expect(await t.all()).toEqual(SEED);
    expect(JSON.parse((await t.store.get(KEEP_PATH))!.content)).toHaveLength(1);
    const again = await runTidy({ store: t.store, now: new Date("2026-12-11T03:17:00Z") });
    expect(again.status).toBe("skipped");
    expect(await t.all()).toEqual(SEED);
  });

  it("stays away for 30 minutes after a write, and when nothing changed since its own commit", async () => {
    const t = await setup();
    t.store.last = { head: "a", at: "2026-12-10T03:00:00Z", subject: "memory: memory_append areas/snoozly.md" };
    expect(await runTidy({ store: t.store, now: NIGHT })).toMatchObject({ status: "skipped", why: expect.stringContaining("30 minutes") as string });
    t.store.last = { head: "a", at: "2026-12-09T03:17:00Z", subject: "memory: nightly_tidy sv_x (2 facts)" };
    expect(await runTidy({ store: t.store, now: NIGHT })).toMatchObject({ status: "skipped", why: expect.stringContaining("nothing has changed") as string });
    expect(t.store.commits).toHaveLength(0);
    t.store.last = { head: "a", at: "2026-12-10T02:40:00Z", subject: "memory: memory_append areas/snoozly.md" };
    expect((await runTidy({ store: t.store, now: NIGHT })).status).toBe("done");
  });

  it("gives way to a write that lands while it plans", async () => {
    const t = await setup();
    const commit = t.store.commitMany.bind(t.store);
    t.store.commitMany = async (...args) => {
      await t.store.seed({ "topics/new.md": "- [stated] Tideglow is a lamp.\n" });
      return commit(...args);
    };
    expect((await runTidy({ store: t.store, now: NIGHT })).status).toBe("skipped");
    expect(t.store.commits).toHaveLength(0);
  });
});

describe("nightly", () => {
  it('does nothing with TIDY = "off"', async () => {
    const t = await setup();
    const spy = vi.spyOn(t.store, "snapshot");
    expect(await nightly({ TIDY: " OFF " }, t.store, NIGHT)).toEqual({ status: "skipped", why: 'TIDY is "off"' });
    expect(spy).not.toHaveBeenCalled();
  });

  it("logs counts only, never memory text", async () => {
    const t = await setup();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect((await nightly({}, t.store, NIGHT)).status).toBe("done");
    expect(log.mock.calls.flat().join(" ")).toMatch(/nightly tidy sv_\S+: 1 folded, 4 to decide/);
    expect(log.mock.calls.flat().join(" ")).not.toContain("Snoozly");
  });

  it("logs a failure and does not throw", async () => {
    const t = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(t.store, "snapshot").mockRejectedValue(new Error("GitHub said 503"));
    expect((await nightly({}, t.store, NIGHT)).status).toBe("skipped");
    expect(error).toHaveBeenCalledOnce();
  });
});
