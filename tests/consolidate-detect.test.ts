import { describe, expect, it } from "vitest";
import {
  consolidate,
  DENSE_THRESHOLD,
  LEXICAL_THRESHOLD,
  MIN_LEXICAL_TOKENS,
  SUPERSEDE_CONTENT_JACCARD,
} from "../src/core/consolidate/index.ts";
import { compatibleValues, jaccard, lexicalSimilarity, prepare, sameValues, similarPairs } from "../src/core/consolidate/similarity.ts";
import { fact, FakeEmbedder, NOW, rng, snapshot } from "./fixtures/consolidate/helpers.ts";

const dups = async (files: Parameters<typeof snapshot>[0], opts: Partial<Parameters<typeof consolidate>[1]> = {}) =>
  (await consolidate(snapshot(files), { now: NOW, ...opts })).duplicates;

describe("similarity", () => {
  it("scores the same words in a different order, case and punctuation as identical", () => {
    expect(lexicalSimilarity(prepare("Alex Example prefers morning meetings."), prepare("alex  example PREFERS morning meetings!"))).toBe(1);
  });

  it("treats ordinals as the same number and spots differing values and negation", () => {
    expect(sameValues(prepare("Launch is on the 3rd of March"), prepare("Launch is on 3 March"))).toBe(true);
    expect(sameValues(prepare("Launch is on 3 March"), prepare("Launch is on 3 April"))).toBe(false);
    expect(sameValues(prepare("Alex likes mornings"), prepare("Alex does not like mornings"))).toBe(false);
    expect(sameValues(prepare("Alex likes mornings"), prepare("Alex doesn't like mornings"))).toBe(false);
  });
  it("compatibleValues allows one line to add a value but not to change one", () => {
    expect(compatibleValues(prepare("44 percent of testers dropped out"), prepare("In October 2025, 44 percent of testers dropped out"))).toBe(true);
    expect(compatibleValues(prepare("Launch is on 3 March"), prepare("Launch is on 14 April"))).toBe(false);
    expect(compatibleValues(prepare("Launch is on 3 March"), prepare("Launch is on 3 March 2027"))).toBe(true);
    expect(compatibleValues(prepare("Alex likes mornings"), prepare("Alex does not like mornings"))).toBe(false);
  });

  it("returns exactly the pairs a brute-force comparison finds (prefix filter is lossless)", () => {
    const next = rng(7);
    const vocab = Array.from({ length: 40 }, (_, i) => `w${i}`);
    const sets = Array.from({ length: 300 }, () => {
      const n = 3 + Math.floor(next() * 8);
      return new Set(Array.from({ length: n }, () => vocab[Math.floor(next() * next() * vocab.length)] as string));
    });
    for (const t of [0.3, 0.44, 0.6, 0.8, 1]) {
      const brute: string[] = [];
      for (let i = 0; i < sets.length; i++) {
        for (let j = i + 1; j < sets.length; j++) if (jaccard(sets[i] as Set<string>, sets[j] as Set<string>) >= t - 1e-9) brute.push(`${i}:${j}`);
      }
      const fast = similarPairs(sets, t).map(([a, b]) => `${a}:${b}`);
      expect(fast.sort()).toEqual(brute.sort());
    }
  });
});

describe("duplicates", () => {
  it("finds exact duplicates in one file and across files", async () => {
    const d = await dups({
      "areas/a.md": [fact("Alex Example reviews pricing every quarter.")],
      "areas/b.md": [fact("Alex Example reviews pricing every quarter."), fact("Something else entirely about hiring.")],
    });
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ similarity: 1, method: "lexical" });
    expect([d[0]?.a.path, d[0]?.b.path]).toEqual(["areas/a.md", "areas/b.md"]);
  });

  it("finds a rephrasing with different punctuation, plurals and word order of filler", async () => {
    const d = await dups({
      "areas/a.md": [
        fact("Snoozly launches on 3 March 2027."),
        fact("Snoozly's launch date is 3 March 2027."),
      ],
    });
    expect(d).toHaveLength(1);
    expect(d[0]?.similarity).toBeGreaterThan(LEXICAL_THRESHOLD);
  });

  it("catches a spelling variant through trigram similarity", async () => {
    const d = await dups({
      "areas/a.md": [fact("Alex organises the Bristol founders dinner."), fact("Alex organizes Bristol founders dinner.")],
    });
    expect(d).toHaveLength(1);
  });

  it("does not pair lines that share words but say different things", async () => {
    const d = await dups({
      "areas/a.md": [
        fact("Snoozly uses Stripe for payments."),
        fact("Snoozly uses Adyen for payments."),
        fact("Alex uses Notion for planning and Linear for tickets."),
        fact("Alex uses Notion for planning."),
      ],
    });
    expect(d).toEqual([]);
  });

  it("does not pair lines whose numbers or dates differ", async () => {
    const d = await dups({
      "areas/a.md": [
        fact("Snoozly launches on 3 March 2027."),
        fact("Snoozly launches on 14 April 2027."),
        fact("Snoozly has 12 employees."),
        fact("Snoozly has 15 employees."),
        fact("The beta runs in March."),
        fact("The beta runs in April."),
      ],
    });
    expect(d).toEqual([]);
  });

  it("does not pair a statement with its negation", async () => {
    const d = await dups({ "areas/a.md": [fact("Alex likes morning meetings."), fact("Alex does not like morning meetings.")] });
    expect(d).toEqual([]);
  });

  it("only treats very short lines as duplicates when they are identical", async () => {
    expect(MIN_LEXICAL_TOKENS).toBe(3);
    expect(await dups({ "areas/a.md": [fact("Alex likes tea."), fact("Alex likes coffee.")] })).toEqual([]);
    expect(await dups({ "areas/a.md": [fact("Alex likes tea."), fact("alex likes tea!")] })).toHaveLength(1);
    expect(await dups({ "areas/a.md": [fact("Runs daily."), fact("Daily runs.")] })).toEqual([]);
  });

  it("skips superseded, expired, not-yet-started and History lines", async () => {
    const text = "Alex Example reviews pricing every quarter.";
    const d = await dups({
      "areas/a.md": {
        lines: [
          fact(text),
          fact(text, { extra: "until:2026-11-01" }),
          fact(text, { extra: "superseded_by:L12345678" }),
          fact(text, { extra: "from:2027-01-01" }),
        ],
        tail: `## History\n${fact(text)}`,
      },
    });
    expect(d).toEqual([]);
  });

  it("chooses the line to keep: stated over inferred, newer over older, then longer", async () => {
    const stated = await dups({
      "areas/a.md": [fact("Alex Example reviews pricing every quarter.", { tag: "stated", at: "2026-10-01" }), fact("Alex Example reviews pricing every quarter.", { tag: "inferred", at: "2026-12-01" })],
    });
    expect(stated[0]?.keep.line).toBe(stated[0]?.a.line);
    const newer = await dups({
      "areas/a.md": [fact("Alex Example reviews pricing every quarter.", { at: "2026-10-01" }), fact("Alex Example reviews pricing every quarter.", { at: "2026-12-01" })],
    });
    expect(newer[0]?.keep.line).toBe(newer[0]?.b.line);
    const longer = await dups({
      "areas/a.md": [fact("Alex Example reviews the pricing every quarter."), fact("Alex Example reviews pricing every quarter.")],
    });
    expect(longer[0]?.keep.line).toBe(longer[0]?.a.line);
  });

  it("applies the thresholds at their edges", async () => {
    const pair = { "areas/a.md": [fact("Snoozly uses Stripe for payments."), fact("Snoozly uses Adyen for payments.")] };
    const score = lexicalSimilarity(prepare("Snoozly uses Stripe for payments."), prepare("Snoozly uses Adyen for payments."));
    expect(await dups(pair, { lexicalThreshold: score })).toHaveLength(1);
    expect(await dups(pair, { lexicalThreshold: score + 0.001 })).toHaveLength(0);
  });

  it("reports many identical copies without comparing every pair", async () => {
    const lines = Array.from({ length: 300 }, () => fact("Alex Example reviews pricing every quarter."));
    const report = await consolidate(snapshot({ "areas/a.md": lines }), { now: NOW });
    // Each copy is paired with the one to keep, not with every other copy.
    expect(report.duplicates).toHaveLength(299);
    expect(report.stats.candidatePairs).toBe(299);
  });
});

describe("duplicates with an embedder", () => {
  const synonyms = [["employees", "staff", "headcount"], ["has", "employs"]];
  const files = {
    "areas/a.md": [fact("Snoozly employs 12 staff."), fact("Snoozly has 12 employees."), fact("Snoozly has 12 employees!")],
  };

  it("finds a paraphrase that shares no words, and labels the method", async () => {
    const embedder = new FakeEmbedder(synonyms);
    const report = await consolidate(snapshot(files), { now: NOW, embedder });
    const methods = report.duplicates.map((d) => d.method).sort();
    expect(methods).toContain("dense");
    expect(methods).toContain("both");
    expect(report.stats.embedder).toBe("fake-bag-of-words");
    expect(report.stats.denseThreshold).toBe(DENSE_THRESHOLD);
    expect(embedder.calls).toBeGreaterThan(0);
  });

  it("labels a pair both when the two scores agree", async () => {
    const report = await consolidate(snapshot({ "areas/a.md": [fact("Alex Example reviews pricing every quarter."), fact("Alex Example reviews pricing every quarter!")] }), {
      now: NOW,
      embedder: new FakeEmbedder(),
    });
    expect(report.duplicates[0]?.method).toBe("both");
    expect(report.duplicates[0]?.similarity).toBe(1);
  });

  it("does not find the paraphrase without the embedder", async () => {
    const report = await consolidate(snapshot({ "areas/a.md": [fact("Snoozly employs 12 staff."), fact("Snoozly has 12 employees.")] }), { now: NOW });
    expect(report.duplicates).toEqual([]);
    expect(report.stats.embedder).toBeNull();
  });

  it("still refuses a dense match whose numbers differ", async () => {
    const report = await consolidate(snapshot({ "areas/a.md": [fact("Snoozly employs 12 staff."), fact("Snoozly has 15 employees.")] }), {
      now: NOW,
      embedder: new FakeEmbedder(synonyms),
    });
    expect(report.duplicates).toEqual([]);
  });

  it("embeds in batches", async () => {
    const embedder = new FakeEmbedder();
    const lines = Array.from({ length: 150 }, (_, i) => fact(`Distinct fact number ${i} about topic${i}.`));
    await consolidate(snapshot({ "areas/a.md": lines }), { now: NOW, embedder });
    expect(embedder.calls).toBe(3);
  });
});

describe("blocking", () => {
  it("finds exactly the pairs a brute-force comparison finds over random lines", async () => {
    const next = rng(11);
    const vocab = ["snoozly", "alex", "pricing", "launch", "march", "april", "stripe", "adyen", "weekly", "review", "board", "deck", "oxford", "founder", "dinner", "budget", "hire", "design", "beta", "users", "12", "15", "not"];
    const lines: string[] = [];
    for (let i = 0; i < 250; i++) {
      const n = 3 + Math.floor(next() * 6);
      lines.push(fact(Array.from({ length: n }, () => vocab[Math.floor(next() * vocab.length)]).join(" ")));
    }
    const report = await consolidate(snapshot({ "areas/a.md": lines }), { now: NOW });
    const preps = lines.map((l) => prepare(l.replace(/^- \[stated\] /, "").replace(/ <!--.*$/, "")));
    const expected = new Set<string>();
    for (let i = 0; i < preps.length; i++) {
      for (let j = i + 1; j < preps.length; j++) {
        const a = preps[i];
        const b = preps[j];
        if (!a || !b || !compatibleValues(a, b)) continue;
        const exact = a.norm === b.norm;
        if (!exact && (a.set.size < MIN_LEXICAL_TOKENS || b.set.size < MIN_LEXICAL_TOKENS)) continue;
        if (lexicalSimilarity(a, b) >= LEXICAL_THRESHOLD) expected.add(`${i}:${j}`);
      }
    }
    expect(expected.size).toBeGreaterThan(5);
    // Identical lines are reported against the best copy only, so compare the set of lines involved and require every brute-force pair
    // to be connected through reported pairs.
    const reported = new Map<number, Set<number>>();
    const link = (x: number, y: number): void => {
      reported.set(x, (reported.get(x) ?? new Set()).add(y));
      reported.set(y, (reported.get(y) ?? new Set()).add(x));
    };
    for (const d of report.duplicates) link(d.a.line - 8, d.b.line - 8);
    for (const key of expected) {
      const [i, j] = key.split(":").map(Number) as [number, number];
      const a = preps[i];
      const b = preps[j];
      if (a?.norm === b?.norm) {
        // Identical text: both must be in some reported pair.
        expect(reported.has(i) && reported.has(j), `identical lines ${i} and ${j} both reported`).toBe(true);
      } else {
        expect(reported.get(i)?.has(j), `pair ${i}:${j} reported`).toBe(true);
      }
    }
    // And nothing is reported that the brute force would not.
    for (const d of report.duplicates) {
      const i = d.a.line - 8;
      const j = d.b.line - 8;
      const a = preps[i];
      const b = preps[j];
      expect(a && b && compatibleValues(a, b) && (a.norm === b.norm || lexicalSimilarity(a, b) >= LEXICAL_THRESHOLD)).toBe(true);
    }
  });

  it("handles 5,000 lines in well under ten seconds without an embedder", async () => {
    const next = rng(5);
    const names = Array.from({ length: 400 }, (_, i) => `person${i}`);
    const topics = ["pricing", "hiring", "roadmap", "budget", "launch", "support", "design", "security"];
    const verbs = ["reviews", "owns", "plans", "approves", "tracks"];
    const files: Record<string, string[]> = {};
    for (let f = 0; f < 50; f++) {
      files[`topics/gen-${String(f).padStart(2, "0")}`.concat(".md")] = Array.from({ length: 100 }, () =>
        fact(
          `${names[Math.floor(next() * names.length)]} ${verbs[Math.floor(next() * verbs.length)]} the ${topics[Math.floor(next() * topics.length)]} for team${Math.floor(next() * 60)} on day ${Math.floor(next() * 300)}.`,
        ),
      );
    }
    const started = Date.now();
    const report = await consolidate(snapshot(files), { now: NOW });
    const elapsed = Date.now() - started;
    expect(report.stats.currentLines).toBe(5000);
    expect(elapsed).toBeLessThan(10_000);
  }, 30_000);
});

describe("conflicts", () => {
  it("reports two current lines with one key in the same file, and ignores closed lines", async () => {
    const r = await consolidate(
      snapshot({
        "areas/a.md": [
          fact("Launch is 3 March 2027.", { key: "snoozly.launch", at: "2026-11-01" }),
          fact("Launch is 14 April 2027.", { key: "snoozly.launch", at: "2026-12-01" }),
          fact("Old price was 5 pounds.", { key: "snoozly.price", at: "2026-01-01", extra: "until:2026-06-01" }),
          fact("Price is 9 pounds.", { key: "snoozly.price", at: "2026-06-01" }),
        ],
      }),
      { now: NOW },
    );
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]?.key).toBe("snoozly.launch");
    expect(r.conflicts[0]?.lines.map((l) => l.line)).toEqual([8, 9]);
  });

  it("reports the same key in two files as one conflict", async () => {
    const r = await consolidate(
      snapshot({
        "areas/a.md": [fact("Price is 9 pounds.", { key: "snoozly.price" })],
        "areas/b.md": [fact("Price is 12 pounds.", { key: "snoozly.price" })],
      }),
      { now: NOW },
    );
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]?.lines.map((l) => l.path)).toEqual(["areas/a.md", "areas/b.md"]);
  });

  it("does not report different keys or unkeyed lines", async () => {
    const r = await consolidate(
      snapshot({
        "areas/a.md": [fact("Price is 9 pounds.", { key: "snoozly.price" }), fact("Launch is 3 March.", { key: "snoozly.launch" }), fact("Price is 12 pounds.")],
      }),
      { now: NOW },
    );
    expect(r.conflicts).toEqual([]);
  });
});

describe("past review", () => {
  it("gives a plain reason that names the window and the date", async () => {
    const r = await consolidate(
      snapshot({
        "areas/a.md": [fact("The lease ends in June.", { at: "2026-03-02" }), fact("Fresh fact about hiring plans.", { at: "2026-12-01" })],
        "profile.md": [fact("Alex is the founder of Snoozly Ltd.", { at: "2026-01-02" })],
        "preferences.md": [fact("Alex prefers short emails.", { at: "2026-04-01" })],
      }),
      { now: NOW },
    );
    const reasons = r.stale.map((s) => `${s.ref.path}:${s.ref.line}: ${s.reason}`);
    expect(reasons).toEqual([
      "areas/a.md:8: areas/ facts are reviewed after 90 days; this line is from 2026-03-02.",
      "preferences.md:8: preferences facts are reviewed after 180 days; this line is from 2026-04-01.",
    ]);
  });

  it("uses the file's updated date for a line without a date, and says so", async () => {
    const r = await consolidate(snapshot({ "areas/a.md": { lines: ["- [stated] An undated fact about hiring."], updated: "2026-03-02" } }), { now: NOW });
    const line = r.stale.find((s) => s.ref.lineId !== "file");
    expect(line?.reason).toBe("areas/ facts are reviewed after 90 days; this line has no date, so the file's updated date (2026-03-02) is used.");
    const file = r.stale.find((s) => s.ref.lineId === "file");
    expect(file?.reason).toBe("areas/ facts are reviewed after 90 days; this file was last updated on 2026-03-02.");
  });

  it("reports a file past its review_after date, and the lines that are not newer than it", async () => {
    const r = await consolidate(
      snapshot({
        "topics/a.md": {
          lines: [fact("Old fact about investors.", { at: "2026-10-01" }), fact("New fact about investors.", { at: "2026-11-20" })],
          updated: "2026-10-01",
          review_after: "2026-11-01",
        },
      }),
      { now: NOW },
    );
    expect(r.stale.map((s) => [s.ref.lineId === "file" ? "file" : s.ref.line, s.reason])).toEqual([
      ["file", "This file's review date (2026-11-01) has passed and the file has not been updated since."],
      [9, "This file's review date (2026-11-01) has passed and this line is not newer than it."],
    ]);
  });

  it("does not report a file that has a future review date or no dates at all", async () => {
    const r = await consolidate(
      snapshot({
        "topics/a.md": { lines: [fact("A fact about investors.", { at: "2026-01-01" })], updated: "2026-01-01", review_after: "2027-06-01" },
        "topics/b.md": { lines: ["- [stated] No date anywhere."] },
      }),
      { now: NOW },
    );
    expect(r.stale).toEqual([]);
  });

  it("does not report closed or History lines", async () => {
    const r = await consolidate(
      snapshot({
        "areas/a.md": {
          lines: [fact("Closed fact about hiring.", { at: "2026-01-01", extra: "until:2026-02-01" })],
          tail: `## History\n${fact("Old history line about hiring.", { at: "2026-01-01" })}`,
        },
      }),
      { now: NOW },
    );
    expect(r.stale.filter((s) => s.ref.lineId !== "file")).toEqual([]);
  });
});

describe("supersede candidates", () => {
  const pairs = async (lines: string[]) => (await consolidate(snapshot({ "areas/a.md": lines }), { now: NOW })).supersedeCandidates;

  it("finds the same subject with a different number, older first", async () => {
    const c = await pairs([fact("Snoozly has 15 employees.", { at: "2026-12-02" }), fact("Snoozly has 12 employees.", { at: "2026-10-01" })]);
    expect(c).toHaveLength(1);
    expect(c[0]?.older.text).toBe("Snoozly has 12 employees.");
    expect(c[0]?.newer.text).toBe("Snoozly has 15 employees.");
    expect(c[0]?.similarity).toBeGreaterThanOrEqual(SUPERSEDE_CONTENT_JACCARD);
  });

  it("finds a changed date or month", async () => {
    const c = await pairs([fact("The board meets on 3 March.", { at: "2026-09-01" }), fact("The board meets on 14 April.", { at: "2026-11-01" })]);
    expect(c).toHaveLength(1);
  });

  it.each([
    ["the same values (that is a duplicate, not an update)", [fact("Snoozly has 12 employees.", { at: "2026-10-01" }), fact("Snoozly has 12 employees!", { at: "2026-12-01" })]],
    ["different subjects", [fact("Snoozly has 12 employees.", { at: "2026-10-01" }), fact("Snoozly has 15 customers.", { at: "2026-12-01" })]],
    ["a shared name only", [fact("Alex has 3 meetings on Monday.", { at: "2026-10-01" }), fact("Alex has 5 invoices to send.", { at: "2026-12-01" })]],
    ["one line without a value", [fact("Snoozly has many employees.", { at: "2026-10-01" }), fact("Snoozly has 15 employees.", { at: "2026-12-01" })]],
    ["a negation", [fact("Snoozly has 12 employees.", { at: "2026-10-01" }), fact("Snoozly does not have 15 employees.", { at: "2026-12-01" })]],
    ["the same date on both lines", [fact("Snoozly has 12 employees.", { at: "2026-12-01" }), fact("Snoozly has 15 employees.", { at: "2026-12-01" })]],
    ["lines without dates", ["- [stated] Snoozly has 12 employees.", "- [stated] Snoozly has 15 employees."]],
    ["keyed lines (those are conflicts)", [fact("Snoozly has 12 employees.", { at: "2026-10-01", key: "snoozly.staff" }), fact("Snoozly has 15 employees.", { at: "2026-12-01", key: "snoozly.staff" })]],
    ["a closed line", [fact("Snoozly has 12 employees.", { at: "2026-10-01", extra: "until:2026-11-01" }), fact("Snoozly has 15 employees.", { at: "2026-12-01" })]],
    ["different wording around the number", [fact("Snoozly has 12 employees in London.", { at: "2026-10-01" }), fact("Snoozly has 15 employees working remotely from Lisbon.", { at: "2026-12-01" })]],
  ])("does not report %s", async (_name, lines) => {
    expect(await pairs(lines)).toEqual([]);
  });
});

describe("report shape", () => {
  it("fills in head, time, thresholds and counts", async () => {
    const r = await consolidate(snapshot({ "areas/a.md": [fact("Alex Example reviews pricing every quarter.")], "README.md": ["- [stated] Not a memory path."] }), {
      now: NOW,
      lexicalThreshold: 0.8,
    });
    expect(r.head).toBe("abc1234def");
    expect(r.generatedAt).toBe("2026-12-09T09:00:00.000Z");
    expect(r.stats).toMatchObject({ today: "2026-12-09", files: 1, currentLines: 1, lexicalThreshold: 0.8, denseThreshold: DENSE_THRESHOLD, embedder: null });
  });

  it("is empty for an empty snapshot", async () => {
    const r = await consolidate({ head: "x", files: [] }, { now: NOW });
    expect(r).toMatchObject({ duplicates: [], conflicts: [], stale: [], supersedeCandidates: [] });
  });
});
