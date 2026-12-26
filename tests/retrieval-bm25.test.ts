import { describe, expect, it } from "vitest";
import { Bm25Retriever, buildCorpus, KEEP_TOP, pruneWeak, type Bm25Options } from "../src/core/retrieval/index.ts";
import type { RetrievalDoc, Snapshot } from "../src/core/types.ts";

const now = new Date("2026-12-09T10:00:00Z");
let heads = 0;

function corpus(files: Record<string, string>): RetrievalDoc[] {
  const s: Snapshot = { head: `bm25-${heads++}`, files: Object.entries(files).map(([path, content], i) => ({ path, content, version: `v${i}` })) };
  return buildCorpus(s, now);
}

const fm = (name: string, extra = "") => `---\nname: ${name}\ndescription: Notes about ${name}.\n${extra}updated: 2026-12-01\n---\n`;
const fact = (text: string, at = "2026-12-01") => `- [stated] ${text} <!-- by:claude at:${at} -->`;

async function texts(q: string, docs: RetrievalDoc[], opts: Bm25Options = {}, k = 20): Promise<string[]> {
  return (await new Bm25Retriever(opts).retrieve(q, docs, k)).map((r) => r.doc.text);
}

const FIRST_ONLY = ["day", "draft", "round", "beta user", "invoice", "pitch", "hire", "sale", "review", "launch"].map((w) => fact(`First ${w} happened this week.`));

describe("Bm25Retriever ranking", () => {
  it("ranks a rare term above a common one", async () => {
    const docs = corpus({
      "topics/work.md": `${fm("work")}${[...FIRST_ONLY, fact("Pricing page draft is ready."), fact("Pricing experiment ends Friday.")].join("\n")}\n`,
    });
    const r = await texts("pricing first", docs, { minRelativeScore: 0 });
    expect(r.slice(0, 2).every((t) => t.startsWith("Pricing"))).toBe(true);
    expect(r).toHaveLength(12);
  });

  it("puts the exact phrase above the same words apart", async () => {
    const docs = corpus({
      "topics/a.md": `${fm("a")}${[fact("The first sleep score shipped in March."), fact("Sleep score is first in the onboarding list.")].join("\n")}\n`,
    });
    expect((await texts("first sleep score", docs))[0]).toBe("The first sleep score shipped in March.");
  });

  it("stems plurals and verb endings", async () => {
    const docs = corpus({ "topics/a.md": `${fm("a")}${fact("Alex Example prefers morning meetings.")}\n${fact("Unrelated note.")}\n` });
    expect(await texts("meeting", docs)).toEqual(["Alex Example prefers morning meetings."]);
    expect(await texts("preferred", docs)).toEqual(["Alex Example prefers morning meetings."]);
  });

  it("returns nothing for empty and stop-word-only queries, or k of 0", async () => {
    const docs = corpus({ "topics/a.md": `${fm("a")}${fact("What is the plan?")}\n` });
    expect(await texts("", docs)).toEqual([]);
    expect(await texts("   ", docs)).toEqual([]);
    expect(await texts("what is the", docs)).toEqual([]);
    expect(await texts("plan", docs, {}, 0)).toEqual([]);
    expect(await texts("plan", [])).toEqual([]);
  });

  it("returns nothing for a term found nowhere", async () => {
    const docs = corpus({ "topics/a.md": `${fm("a")}${fact("Snoozly ships in April.")}\n` });
    expect(await texts("zebra", docs)).toEqual([]);
  });

  it("finds the file-level doc when only the file's name or aliases match", async () => {
    const docs = corpus({
      "people/alex-example.md": `${fm("Alex Example", "aliases: [AE]\n")}${fact("Prefers morning calls.")}\n`,
      "topics/other.md": `${fm("other")}${fact("Morning calls are cheaper.")}\n`,
    });
    const r = await new Bm25Retriever().retrieve("Alex", docs, 10);
    expect(r.map((x) => x.doc.id)).toEqual(["people/alex-example.md#file"]);
  });

  it("lets the file name lift a matching line above the same line elsewhere", async () => {
    const docs = corpus({
      "areas/snoozly.md": `${fm("snoozly")}${fact("Pricing is set at four pounds.")}\n`,
      "areas/other.md": `${fm("other")}${fact("Pricing is set at four pounds.")}\n`,
    });
    const r = await new Bm25Retriever().retrieve("snoozly pricing", docs, 10);
    expect(r[0]!.doc.path).toBe("areas/snoozly.md");
    expect(r[0]!.doc.fileLevel).toBe(false);
    const flat = (await new Bm25Retriever({ fieldWeights: { name: 0, description: 0 } }).retrieve("snoozly pricing", docs, 10)).filter((x) => !x.doc.fileLevel);
    expect(flat.map((x) => x.doc.path)).toEqual(["areas/other.md", "areas/snoozly.md"]); // a tie, broken by path
    expect(flat[0]!.score).toBeCloseTo(flat[1]!.score, 12);
  });

  it("counts a project's folder name as a name of its files when asked to, as strongly as the file's own name", async () => {
    const same = (name: string) => fm(name).replace(/description: .*/, "description: Invented notes.");
    const docs = corpus({
      "projects/alpha/overview.md": `${same("overview")}${fact("The budget is 900 pounds.")}\n`,
      "projects/beta/overview.md": `${same("overview")}${fact("The budget is 400 pounds.")}\n`,
      "projects/beta/topics/alpha.md": `${same("alpha")}${fact("The budget is 100 pounds.")}\n`,
    });
    const lines = async (opts: Bm25Options) => (await new Bm25Retriever(opts).retrieve("alpha budget", docs, 10)).filter((x) => !x.doc.fileLevel);
    const v2 = await lines({});
    expect(v2.map((x) => x.doc.path)).toEqual(["projects/beta/topics/alpha.md", "projects/alpha/overview.md", "projects/beta/overview.md"]);
    expect(v2[1]!.score).toBeCloseTo(v2[2]!.score, 12);
    const v3 = await lines({ projectNames: true });
    expect(v3[2]!.doc.path).toBe("projects/beta/overview.md");
    expect(v3[0]!.score).toBeCloseTo(v3[1]!.score, 12);
    expect(await lines({})).toEqual(v2); // the two indexes of one corpus are kept apart
  });

  it("does not count a folder name twice when the file already has it", async () => {
    const docs = corpus({ "projects/sleep-coach/profile.md": `${fm("Sleep Coach")}${fact("Costs 9 pounds.")}\n` });
    const score = async (opts: Bm25Options) => (await new Bm25Retriever(opts).retrieve("sleep coach costs", docs, 10)).map((x) => x.score);
    expect(await score({ projectNames: true })).toEqual(await score({}));
  });

  it("weights a name match above a description match", async () => {
    const docs = corpus({
      "areas/budget.md": `---\nname: budget\ndescription: Money matters.\n---\n${fact("Quarterly plan agreed.")}\n`,
      "areas/plans.md": `---\nname: plans\ndescription: The budget and other plans.\n---\n${fact("Quarterly plan agreed.")}\n`,
    });
    const r = await new Bm25Retriever().retrieve("budget quarterly", docs, 10);
    expect(r.filter((x) => !x.doc.fileLevel)[0]!.doc.path).toBe("areas/budget.md");
  });

  it("indexes the section heading", async () => {
    const docs = corpus({ "areas/snoozly.md": `${fm("snoozly")}## Pricing\n${fact("Four pounds a month.")}\n## Team\n${fact("Two engineers.")}\n` });
    expect(await texts("pricing", docs)).toEqual(["Four pounds a month."]);
    expect(await texts("pricing", docs, { fieldWeights: { heading: 0 } })).toEqual([]);
  });

  it("expands alias groups both ways, like v1", async () => {
    const docs = corpus({
      "topics/entrepreneur-first.md": `${fm("Entrepreneur First", "aliases: [EF]\n")}${fact("Cohort starts in April.")}\n`,
      "areas/career.md": `${fm("career")}${fact("Had a call with an Entrepreneur First partner.")}\n${fact("EF interview booked.")}\n${fact("First draft of the deck.")}\n`,
    });
    const ef = await texts("EF", docs);
    expect(ef).toContain("Had a call with an Entrepreneur First partner.");
    expect(ef).toContain("EF interview booked.");
    expect(ef).not.toContain("First draft of the deck.");
    const long = await texts("Entrepreneur First", docs);
    expect(long).toContain("EF interview booked.");
    expect(long).not.toContain("First draft of the deck.");
  });

  it("only expands aliases of files in the searched corpus", async () => {
    const docs = corpus({
      "topics/entrepreneur-first.md": `${fm("Entrepreneur First", "aliases: [EF]\n")}`,
      "areas/career.md": `${fm("career")}${fact("Had a call with an Entrepreneur First partner.")}\n`,
    });
    const scoped = docs.filter((d) => d.path.startsWith("areas/"));
    expect(await texts("EF", scoped)).toEqual([]);
  });

  it("is deterministic and reuses the cached index", async () => {
    const same = Array.from({ length: 10 }, (_, i) => fact(`First item ${i} happened.`));
    const docs = corpus({ "topics/b.md": `${fm("b")}${same.join("\n")}\n`, "topics/a.md": `${fm("a")}${same.join("\n")}\n` });
    const bm = new Bm25Retriever();
    const a = await bm.retrieve("first", docs, 20);
    const b = await new Bm25Retriever().retrieve("first", docs, 20);
    expect(b.map((x) => x.doc.id)).toEqual(a.map((x) => x.doc.id));
    // All twenty lines tie on score, so the order is by path, then line.
    expect(a.map((x) => `${x.doc.path}:${x.doc.line}`)).toEqual([
      ...Array.from({ length: 10 }, (_, i) => `topics/a.md:${i + 6}`),
      ...Array.from({ length: 10 }, (_, i) => `topics/b.md:${i + 6}`),
    ]);
  });

  it("keeps scores finite with b = 1 and an alias made of stop words", async () => {
    const docs = corpus({ "topics/the-band.md": `${fm("The Band", "aliases: [The]\n")}${fact("The")}\n${fact("The band played.")}\n` });
    const r = await new Bm25Retriever({ b: 1 }).retrieve("the band", docs, 10);
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((x) => Number.isFinite(x.score))).toBe(true);
  });

  it("rejects out-of-range options", () => {
    expect(() => new Bm25Retriever({ k1: -1 })).toThrow(RangeError);
    expect(() => new Bm25Retriever({ b: 1.5 })).toThrow(RangeError);
    expect(() => new Bm25Retriever({ fieldWeights: { text: Number.NaN } })).toThrow(RangeError);
    expect(() => new Bm25Retriever({ minRelativeScore: 2 })).toThrow(RangeError);
  });
});

describe("weak-match pruning", () => {
  const strong = Array.from({ length: 6 }, (_, i) => fact(`Snoozly launch plan step ${i} for the beta.`));
  const weak = Array.from({ length: 30 }, (_, i) => fact(`Plan number ${i} for something else entirely, a long line about many unrelated things.`));
  const docs = corpus({ "topics/a.md": `${fm("a")}${[...strong, ...weak].join("\n")}\n` });

  it("drops weak matches of a multi-term query, after the first five", async () => {
    const pruned = await texts("snoozly launch beta plan", docs, {}, 50);
    const all = await texts("snoozly launch beta plan", docs, { minRelativeScore: 0 }, 50);
    expect(all).toHaveLength(36);
    expect(pruned.length).toBeLessThan(all.length);
    expect(pruned.length).toBeGreaterThanOrEqual(6);
    expect(pruned).toEqual(all.slice(0, pruned.length));
  });

  it("keeps every match of a single-term query", async () => {
    expect(await texts("plan", docs, {}, 50)).toHaveLength(36);
  });

  it("never prunes inside the first KEEP_TOP results", () => {
    const sorted = [100, 1, 1, 1, 1, 1, 1].map((score) => ({ score }));
    expect(pruneWeak(sorted, 3, 0.3)).toHaveLength(KEEP_TOP);
    expect(pruneWeak(sorted, 1, 0.3)).toHaveLength(7);
    expect(pruneWeak(sorted, 3, 0)).toHaveLength(7);
    expect(pruneWeak([], 3, 0.3)).toEqual([]);
  });
});

describe("Bm25Retriever performance", () => {
  it("builds the index and answers 50 queries over 2,000 docs well under a second", async () => {
    const words = ["sleep", "launch", "pricing", "beta", "reminder", "investor", "hiring", "roadmap", "evening", "android", "budget", "partner", "cohort", "metrics", "churn", "survey", "design", "server", "privacy", "growth"];
    const files: Record<string, string> = {};
    for (let f = 0; f < 40; f++) {
      const lines = Array.from({ length: 49 }, (_, i) => {
        const pick = (n: number) => words[(f * 7 + i * 3 + n * 5) % words.length];
        return fact(`Note ${f}-${i} about ${pick(0)} and ${pick(1)}, with ${pick(2)} follow-up for team ${f % 5}.`);
      });
      files[`topics/file-${f}.md`] = `${fm(`file ${f}`)}${lines.join("\n")}\n`;
    }
    const docs = corpus(files);
    expect(docs).toHaveLength(2000);
    const queries = Array.from({ length: 50 }, (_, i) => `${words[i % 20]} ${words[(i * 3 + 1) % 20]} team ${i % 5}`);
    const bm = new Bm25Retriever();
    const start = performance.now();
    for (const q of queries) await bm.retrieve(q, docs, 50);
    const ms = performance.now() - start;
    expect(ms).toBeLessThan(1000);
  });
});
