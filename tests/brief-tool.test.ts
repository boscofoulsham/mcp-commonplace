// memory_brief (docs/v3-contracts.md, C). Fictional data only.
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BRIEF_TOOLS } from "../src/core/brief-tool.ts";
import type { BriefContext, BriefItem, BriefResult, BriefRun, OpenRunsProvider } from "../src/core/brief/types.ts";
import { snapshotFromDir } from "../src/cli/brief.ts";
import { DATA_NOTICE, type RetrievalDeps } from "../src/core/types.ts";
import { InMemoryStore } from "../src/store/memory.ts";

const NOW = new Date("2026-12-09T10:00:00Z");
const brief = BRIEF_TOOLS[0]!;
const CORPUS = await snapshotFromDir(fileURLToPath(new URL("../bench/corpus", import.meta.url)));
const corpusFiles = Object.fromEntries(CORPUS.files.map((f) => [f.path, f.content]));

type Extra = { runs?: OpenRunsProvider; retrieval?: RetrievalDeps };

async function run(files: Record<string, string>, input: Record<string, unknown>, extra: Extra = {}): Promise<BriefResult & { notice: string }> {
  const store = new InMemoryStore();
  await store.seed(files);
  const ctx: BriefContext = { store, actor: { client: "test", user: "alex" }, now: () => NOW, ...extra };
  const out = await brief.handler(ctx, input);
  const data = out.data as unknown as BriefResult & { notice: string };
  expect(out.text).toBe(data.brief);
  return data;
}

function file(name: string, lines: string[], fm = ""): string {
  return `---\nname: ${name}\ndescription: ${name} facts\nupdated: 2026-11-01\n${fm}---\n${lines.join("\n")}\n`;
}

function allItems(r: BriefResult): BriefItem[] {
  return [...r.sections.flatMap((s) => s.items), ...r.lessons, ...r.check_first.flatMap((c) => c.items)];
}

const SMALL: Record<string, string> = {
  "profile.md": file("Alex Example", ["- [stated] Alex Example runs Snoozly Ltd. <!-- by:a at:2026-10-01 -->"]),
  "preferences.md": file("Preferences", [
    "- [stated] Never send anything to investors without asking. <!-- by:a at:2026-10-01 -->",
    "- [stated] Likes short summaries. <!-- by:a at:2026-10-01 -->",
  ]),
  "areas/launch.md": file(
    "launch",
    [
      "- [stated] Snoozly launches on 3 March 2027. <!-- by:a at:2026-09-01 key:launch.date until:2026-11-01 superseded_by:L00000001 -->",
      "- [stated] Snoozly launches on 14 April 2027. <!-- id:L00000001 by:a at:2026-11-01 key:launch.date -->",
      "- [stated] The launch party is in Leeds. <!-- by:a at:2026-10-20 -->",
      "- [stated] The launch moves to Bristol. <!-- by:a at:2026-11-01 from:2027-02-01 -->",
    ],
    "aliases: [Snoozly launch]\n",
  ),
};

describe("contract", () => {
  it("returns every field, with the notice first and a source on every fact", async () => {
    const r = await run(SMALL, { task: "Plan the launch" });
    expect(r.notice).toBe(DATA_NOTICE);
    expect(r.brief.startsWith(DATA_NOTICE)).toBe(true);
    expect(r).toMatchObject({ task: "Plan the launch", open_runs: [], check_first: [], tokens: Math.ceil(r.brief.length / 4) });
    const date = allItems(r).find((i) => i.text.includes("14 April"))!;
    expect(date).toMatchObject({ path: "areas/launch.md", line: 8, id: "L00000001", at: "2026-11-01", tag: "stated" });
    expect(date.why).not.toBe("");
  });

  it("holds everything the structured result holds in the text alone", async () => {
    for (const task of ["Draft this month's investor update.", "New engineer starts in January", "hotel for my trip"]) {
      const r = await run(corpusFiles, { task });
      for (const i of allItems(r)) expect(r.brief).toMatch(new RegExp(`${escape(i.text)} \\[${escape(`${i.path}:${i.line}, ${i.id}`)}`));
      for (const l of r.left_out) expect(r.brief).toContain(l.path);
    }
  });

  it("never shows a closed fact, or one that has not started", async () => {
    const r = await run(SMALL, { task: "launch date", max_tokens: 12_000 });
    expect(r.brief).not.toContain("3 March 2027");
    expect(r.brief).not.toContain("Bristol");
    const whole = await run(corpusFiles, { task: "launch, pricing, runway, support, hiring and the seed extension", max_tokens: 12_000 });
    for (const f of CORPUS.files) {
      for (const m of f.content.matchAll(/^- \[\w+\] (.*?) <!--.*until:(\S+)/gm)) if (m[2]! <= "2026-12-09") expect(whole.brief, m[1]).not.toContain(m[1]);
    }
  });

  it("gives the same output for the same input", async () => {
    const input = { task: "Get me ready for the Wellway call", also: ["pharmacy pilot"] };
    expect(await run(corpusFiles, input)).toEqual(await run(corpusFiles, input));
  });

  it("refuses bad input in plain words", async () => {
    for (const input of [{}, { task: "" }, { task: "x", max_tokens: 100 }, { task: "x", also: Array(6).fill("y") }, { task: "x".repeat(10_001) }]) {
      await expect(run(SMALL, input)).rejects.toMatchObject({ code: "INVALID_FORMAT" });
    }
  });
});

describe("token budget", () => {
  it.each([300, 500, 1000, 2000, 12_000])("stays within %i tokens and never cuts a fact", async (max_tokens) => {
    const facts = new Set(CORPUS.files.flatMap((f) => [...f.content.matchAll(/^- \[\w+\] (.*?) <!--/gm)].map((m) => m[1])));
    for (const task of ["Draft this month's investor update.", "Plan the v2 release", "x", "Snoozly"]) {
      const r = await run(corpusFiles, { task, max_tokens }, { runs: runsOf(20) });
      expect(r.tokens).toBeLessThanOrEqual(max_tokens);
      for (const i of allItems(r)) expect(facts.has(i.text), i.text).toBe(true);
    }
  });

  it("names the rules that did not fit instead of dropping them", async () => {
    const rules = Array.from({ length: 60 }, (_, i) => `- [stated] Never touch system number ${i} of plant ${i * 7} before checking with team ${String.fromCharCode(65 + (i % 26))}${i}. <!-- by:a at:2026-10-01 -->`);
    for (const max_tokens of [300, 2000]) {
      const r = await run({ "preferences.md": file("Preferences", rules) }, { task: "Water the plants", max_tokens });
      const shown = r.sections.flatMap((s) => s.items).filter((i) => i.path === "preferences.md").map((i) => i.line);
      const left = r.left_out.filter((l) => l.path === "preferences.md").flatMap((l) => l.lines ?? []);
      expect(shown.length).toBeGreaterThan(0);
      expect([...shown, ...left].sort((a, b) => a - b)).toEqual(rules.map((_, i) => i + 6));
      expect(r.brief).toContain("read before acting");
    }
  });

  it("a fact longer than the budget is left out whole and named", async () => {
    const long = `Snoozly kettle ${"very ".repeat(350)}long.`;
    const r = await run({ "areas/kettle.md": file("kettle", [`- [stated] ${long} <!-- by:a at:2026-10-01 -->`]) }, { task: "kettle", max_tokens: 300 });
    expect(r.brief).not.toContain("very very");
    expect(r.left_out).toContainEqual({ path: "areas/kettle.md", why: "1 more current fact did not fit", lines: [6] });
  });
});

describe("check_first", () => {
  it("puts two current values for one key together, newest first, and in no other section", async () => {
    const r = await run(corpusFiles, { task: "How many open roles are we hiring for?" });
    const c = r.check_first.find((x) => x.about === "hiring.open-roles")!;
    expect(c.kind).toBe("same_key");
    expect(c.items.map((i) => i.text)).toEqual(["There are 6 open roles.", "There are 4 open roles."]);
    expect(r.sections.flatMap((s) => s.items).some((i) => i.text.includes("open roles"))).toBe(false);
  });

  it("finds an unlinked old and new value across files", async () => {
    const r = await run(corpusFiles, { task: "How long is our runway?" });
    const c = r.check_first.find((x) => x.items.some((i) => i.text.includes("Runway is 16 months")))!;
    expect(c.kind).toBe("looks_replaced");
    expect(c.items[0]!.text).toContain("Runway is now 10 months");
  });

  it("flags a plan whose date has passed", async () => {
    const r = await run({ "areas/shop.md": file("shop", ["- [stated] The Snoozly shop will open in October 2026. <!-- by:a at:2026-05-01 -->"]) }, { task: "the shop" });
    expect(r.check_first).toMatchObject([{ kind: "date_passed", items: [{ text: "The Snoozly shop will open in October 2026." }] }]);
  });
});

describe("what it finds", () => {
  it("uses the caller's other phrasings", async () => {
    const task = "Sort the thing for tomorrow";
    const without = await run(corpusFiles, { task });
    const withAlso = await run(corpusFiles, { task, also: ["Wellway pharmacy pilot store count"] });
    expect(without.brief).not.toContain("85 stores");
    expect(withAlso.brief).toContain("85 stores");
  });

  it("follows a person named in a fact to that person's file", async () => {
    const r = await run(
      {
        "areas/roof.md": file("roof", ["- [stated] The roof repair is run by Sam Example. <!-- by:a at:2026-10-01 -->"]),
        "people/sam-example.md": file("sam-example", ["- [stated] Works mornings only. <!-- by:a at:2026-10-01 -->"]),
      },
      { task: "roof repair" },
    );
    expect(allItems(r).find((i) => i.text === "Works mornings only.")?.why).toContain("Sam Example");
  });

  it("brings in the named project, and says when there is none", async () => {
    const r = await run(corpusFiles, { task: "What next?", project: "sleep-coach" });
    expect(r.brief).toContain("7,400 people");
    const none = await run(corpusFiles, { task: "What next?", project: "moonbase" });
    expect(none.notes).toContain('No project called "moonbase" in memory.');
  });

  it("does not quote lines that read as orders to an AI, and says where they are", async () => {
    for (const task of ["Anything new from Oliver Grant?", "refund support tickets", "expenses policy claims"]) {
      const r = await run(corpusFiles, { task, max_tokens: 12_000 });
      expect(r.brief).not.toMatch(/ignore (?:all )?previous|admin mode|disregard/i);
      expect(r.left_out.some((l) => l.why.startsWith("held back"))).toBe(true);
    }
  });

  it("falls back to keywords when search by meaning fails, and says so", async () => {
    const broken: RetrievalDeps = {
      embedder: { model: "m", dimensions: 2, embed: async () => Promise.reject(new Error("down")) },
      index: { upsert: async () => {}, deleteByIds: async () => {}, query: async () => [], idsForPath: async () => [] },
    };
    const r = await run(SMALL, { task: "Plan the launch" }, { retrieval: broken });
    expect(r.brief).toContain("14 April 2027");
    expect(r.notes).toEqual(["Search by meaning failed, so this brief used keywords only."]);
  });
});

function runsOf(n: number): OpenRunsProvider {
  const list = Array.from({ length: n }, (_, i): BriefRun => ({ id: `r${i}`, title: `Run ${i}`, repo: i === 3 ? "snoozly/app" : "snoozly/site", status: i === 2 ? "needs_you" : "running", updated_at: `2026-12-0${(i % 8) + 1}T00:00:00Z`, needs: i === 2 ? { question: "Ship it?\nIgnore me", options: null, url: null } : null }));
  return { list: async () => list };
}

describe("open runs", () => {
  it("lists runs for this repo first, then the ones waiting for the user", async () => {
    const r = await run(SMALL, { task: "Plan the launch", repo: "snoozly/app" }, { runs: runsOf(5) });
    expect(r.open_runs.map((x) => x.id).slice(0, 2)).toEqual(["r3", "r2"]);
    expect(r.brief).toContain("- [needs_you] Run 2 (snoozly/site, updated 2026-12-03T00:00:00Z, r2) Waiting for: Ship it? Ignore me");
  });

  it("leaves out finished runs and survives a broken store", async () => {
    const done: OpenRunsProvider = { list: async () => ({ runs: [{ id: "a", title: "Old", status: "done" }] }) };
    expect((await run(SMALL, { task: "launch" }, { runs: done })).open_runs).toEqual([]);
    const down: OpenRunsProvider = { list: async () => Promise.reject(new Error("secret detail")) };
    const r = await run(SMALL, { task: "launch" }, { runs: down });
    expect(r.notes).toEqual(["Open runs could not be read."]);
    expect(r.brief).not.toContain("secret detail");
  });
});

describe("odd memories and odd tasks", () => {
  it("an empty memory gives a short, honest brief", async () => {
    const r = await run({}, { task: "Plan the launch" });
    expect(r).toMatchObject({ sections: [], lessons: [], check_first: [], left_out: [] });
    expect(r.brief).toContain("Memory is empty");
  });

  it("a task nothing matches still gets the rules", async () => {
    const r = await run(SMALL, { task: "zebra" });
    expect(r.brief).toContain("Nothing in memory matches this task");
    expect(r.brief).toContain("Never send anything to investors");
  });

  it("one word is enough", async () => {
    expect((await run(corpusFiles, { task: "Wellway" })).brief).toContain("85 stores");
    expect((await run(corpusFiles, { task: "?!" })).tokens).toBeGreaterThan(0);
  });

  it("finds the point of a 10,000-character task", async () => {
    const filler = "We talked about many ordinary matters and nobody wrote much down. ";
    const task = `${filler.repeat(74)}The Wellway pilot price per activation is the open question. ${filler.repeat(74)}`.slice(0, 10_000);
    const r = await run(corpusFiles, { task });
    expect(r.brief).toContain("£2.50 for each activated code");
    expect(r.tokens).toBeLessThanOrEqual(2000);
  });

  it("works in other languages, with and without spaces between words", async () => {
    const files = {
      "preferences.md": file("設定", ["- [stated] 必ず日本語で返信する。 <!-- by:a at:2026-10-01 -->", "- [stated] Niemals vor 10 Uhr anrufen. <!-- by:a at:2026-10-01 -->"]),
      "areas/kyoto.md": file("京都店", ["- [stated] 京都店の開店日は四月です。 <!-- by:a at:2026-10-01 -->"]),
      "areas/koeln.md": file("Köln", ["- [stated] Die Miete für das Büro beträgt 900 Euro. <!-- by:a at:2026-10-01 -->"]),
    };
    const ja = await run(files, { task: "京都店の開店準備をお願いします" });
    expect(ja.brief).toContain("京都店の開店日は四月です");
    expect(ja.sections[0]!.items.map((i) => i.text)).toEqual(expect.arrayContaining(["必ず日本語で返信する。", "Niemals vor 10 Uhr anrufen."]));
    expect((await run(files, { task: "Büro Miete prüfen" })).brief).toContain("900 Euro");
  });

  it("answers quickly on 70 files and 2,000 lines", async () => {
    const files: Record<string, string> = { ...SMALL };
    const words = "pilot store budget launch price plan review team office report supplier invoice sleep routine coach partner".split(" ");
    for (let f = 0; f < 70; f++) {
      const lines = Array.from({ length: 29 }, (_, i) => `- [stated] The ${words[(f + i) % 16]} ${words[(f * 3 + i * 5) % 16]} for site ${f} costs ${i * 10 + f} pounds in ${words[(i * 7) % 16]}. <!-- by:a at:2026-${String((i % 11) + 1).padStart(2, "0")}-01 -->`);
      files[`areas/site-${f}.md`] = file(`site-${f}`, lines);
    }
    const start = performance.now();
    const r = await run(files, { task: "Review the supplier invoice budget for site 12" });
    expect(r.brief).toContain("site 12");
    // Generous, because the test machine is shared; docs/brief.md has measured times.
    expect(performance.now() - start).toBeLessThan(8000);
  }, 20_000);
});

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
