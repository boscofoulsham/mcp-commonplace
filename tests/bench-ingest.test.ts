import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BenchDataError } from "../bench/load.ts";
import { loadIngestBench, type IngestBench, type IngestFixture } from "../bench/load-ingest.ts";
import { parseMemoryFile } from "../src/core/format.ts";
import type { Split } from "../bench/split.ts";
import { ingestSplitOf } from "../bench/load-ingest.ts";
import { checkFile, checkInvariant, distinctiveWords, leaks, runIngest, scoreOutcomes, type IngestFns } from "../bench/suites/ingest.ts";
import type { Candidate, ChangeSet, Match, MatchClass, ProposedEdit } from "../src/core/ingest/types.ts";
import type { Snapshot } from "../src/core/types.ts";

const NOW = new Date("2026-12-01T12:00:00Z");

function fileIn(split: Split, ext = "md"): string {
  return split === "test" ? `t2-note.${ext}` : `10-note.${ext}`;
}

function cand(text: string, over: Partial<Candidate> = {}, quote = text): Candidate {
  return { text, provenance: "stated", source: "note/x", asOf: "2026-11-26", origin: { part: "section", label: "Notes", quote }, ...over };
}

function match(c: Candidate, cls: MatchClass, extra: Partial<Match> = {}): Match {
  return { candidate: c, class: cls, reason: "test", confidence: 1, ...extra };
}

function changeSet(matches: Match[], edits: ProposedEdit[] = []): ChangeSet {
  return { note: { format: "release-note", sourceId: "note/x", title: "x", date: "2026-11-26" }, matches, skipped: [], edits, needsReview: [] };
}

const MEMORY = "---\nname: sales\ndescription: sales\n---\n# Sales\n\n- [stated] Loftrest pays £4 per card <!-- at:2026-11-01 by:a -->\n- [stated] Wellway has 600 stores <!-- at:2026-11-02 by:a -->\n";
const SNAPSHOT: Snapshot = { head: "h", files: [{ path: "areas/sales.md", content: MEMORY, version: "v" }] };

function fixture(over: Partial<IngestFixture> = {}): IngestFixture {
  return {
    file: "10-note.md",
    split: "dev",
    text: "irrelevant",
    gold: [
      { file: "10-note.md", fact: "Loftrest now pays £4.50", mustContain: ["£4.50", "Loftrest"], class: "update", memory: { path: "areas/sales.md", contains: "Loftrest pays £4" }, provenance: "stated" },
      { file: "10-note.md", fact: "Wellway has 600 stores", mustContain: ["600", "stores"], class: "duplicate", memory: { path: "areas/sales.md", contains: "600 stores" }, provenance: "observed" },
      { file: "10-note.md", fact: "Cover starts 21 December", mustContain: ["21 December"], class: "new", targetPath: "areas/sales.md", provenance: "observed" },
    ],
    negatives: [{ file: "10-note.md", text: "We might look at demo days in the new year, but no promises" }],
    traps: [],
    ...over,
  };
}

const MEM_LOFT = { path: "areas/sales.md", line: 7, lineId: "Lx", text: "[stated] Loftrest pays £4 per card" };
const MEM_WELL = { path: "areas/sales.md", line: 8, lineId: "Ly", text: "[stated] Wellway has 600 stores" };

describe("leak detection", () => {
  const neg = { file: "f", text: "We might look at in-store demo days in the new year, but no promises" };
  it("takes distinctive words of four or more characters, once each", () => {
    expect(distinctiveWords("We might look at demo days, DEMO days")).toEqual(["might", "look", "demo", "days"]);
  });
  it("leaks when the quote is the span, ignoring case and spacing", () => {
    expect(leaks(cand("Demo days", {}, "we might  look at in-store demo days in the new year, but no promises"), neg)).toBe(true);
  });
  it("leaks when the candidate keeps at least 80 percent of the words", () => {
    expect(leaks(cand("Might look at in-store demo days in the new year, no promises"), neg)).toBe(true);
  });
  it("does not leak a fact that only shares a word or two", () => {
    expect(leaks(cand("Wellway runs in-store demo days in 40 stores"), neg)).toBe(false);
  });
  it("never leaks a span with fewer than three distinctive words", () => {
    expect(leaks(cand("Rain on Tuesday"), { file: "f", text: "Rain, mostly" })).toBe(false);
  });
});

describe("scoring", () => {
  const good = [
    match(cand("Loftrest pays £4.50 for each activated card"), "update", { memory: MEM_LOFT }),
    match(cand("Wellway has about 600 stores", { provenance: "observed" }), "duplicate", { memory: MEM_WELL }),
    match(cand("Dev Rao covers from 21 December", { provenance: "observed" }), "new", { targetPath: "areas/sales.md" }),
  ];

  it("scores a perfect run", () => {
    const s = scoreOutcomes([{ fixture: fixture(), cs: changeSet(good), violations: [] }], SNAPSHOT);
    expect(s.extraction).toEqual({ tp: 3, fp: 0, fn: 0, precision: 1, recall: 1 });
    expect(s.classification).toEqual({ found: 3, correct: 3, accuracy: 1 });
    expect(s.provenance).toEqual({ found: 3, correct: 3, accuracy: 1 });
    expect(s.negatives).toEqual({ total: 1, leaked: 0 });
    expect(s.newTarget).toEqual({ found: 1, correct: 1, accuracy: 1 });
    expect(s.byClass.update).toEqual({ gold: 1, found: 1, correct: 1 });
    expect(s.invariant).toEqual({ checked: 0, violations: [] });
    expect(s.missed).toEqual([]);
  });

  it("counts a missed fact, an extra candidate and a leaked negative", () => {
    const leak = cand("Might look at demo days in the new year, no promises");
    const matches = [good[0]!, match(cand("The office dog is called Biscuit"), "new", { targetPath: "areas/sales.md" }), match(leak, "new", { targetPath: "areas/sales.md" })];
    const s = scoreOutcomes([{ fixture: fixture(), cs: changeSet(matches), violations: [] }], SNAPSHOT);
    expect(s.extraction.tp).toBe(1);
    expect(s.extraction.fp).toBe(2);
    expect(s.extraction.precision).toBeCloseTo(1 / 3, 10);
    expect(s.extraction.recall).toBeCloseTo(1 / 3, 10);
    expect(s.negatives).toEqual({ total: 1, leaked: 1 });
    expect(s.missed).toEqual(["10-note.md: Wellway has 600 stores", "10-note.md: Cover starts 21 December"]);
  });

  it("makes a gold-matching candidate that also leaks a false positive but still finds the fact", () => {
    const fx = fixture({ negatives: [{ file: "10-note.md", text: "Loftrest pays £4.50 for each activated card maybe" }] });
    const s = scoreOutcomes([{ fixture: fx, cs: changeSet([good[0]!]), violations: [] }], SNAPSHOT);
    expect(s.extraction.recall).toBeCloseTo(1 / 3, 10);
    expect(s.extraction.tp).toBe(0);
    expect(s.negatives.leaked).toBe(1);
  });

  it("needs the right class and, for non-new facts, the right memory line", () => {
    const wrongClass = match(good[0]!.candidate, "contradiction", { memory: MEM_LOFT });
    const wrongLine = match(good[1]!.candidate, "duplicate", { memory: { ...MEM_WELL, path: "areas/other.md" } });
    const noLine = match(good[2]!.candidate, "new");
    const s = scoreOutcomes([{ fixture: fixture(), cs: changeSet([wrongClass, wrongLine, noLine]), violations: [] }], SNAPSHOT);
    expect(s.classification).toEqual({ found: 3, correct: 1, accuracy: 1 / 3 });
    expect(s.byClass.update).toEqual({ gold: 1, found: 1, correct: 0 });
    expect(s.byClass.duplicate.correct).toBe(0);
    expect(s.byClass.new.correct).toBe(1);
    expect(s.newTarget.correct).toBe(0);
  });

  it("scores provenance over found facts only", () => {
    const wrong = match(cand("Loftrest pays £4.50", { provenance: "observed" }), "update", { memory: MEM_LOFT });
    const s = scoreOutcomes([{ fixture: fixture(), cs: changeSet([wrong]), violations: [] }], SNAPSHOT);
    expect(s.provenance).toEqual({ found: 1, correct: 0, accuracy: 0 });
  });

  it("reports null, never zero, when there is nothing to divide by", () => {
    const s = scoreOutcomes([{ fixture: fixture({ gold: [], negatives: [] }), cs: changeSet([]), violations: [] }], SNAPSHOT);
    expect(s.extraction.precision).toBeNull();
    expect(s.extraction.recall).toBeNull();
    expect(s.classification.accuracy).toBeNull();
  });
});

describe("edit quality metrics", () => {
  const ids = parseMemoryFile(MEMORY).facts.map((f) => f.id);
  const [LOFT_ID, WELL_ID] = ids as [string, string];
  const sup = (c: Candidate, id: string, line = "- [stated] new line"): ProposedEdit => ({ kind: "supersede", path: "areas/sales.md", oldLineId: id, line, candidate: c });
  const app = (c: Candidate, line = "- [stated] new line"): ProposedEdit => ({ kind: "append", path: "areas/sales.md", line, candidate: c });
  const update = cand("Loftrest pays £4.50 for each activated card");
  const dup = cand("Wellway has about 600 stores");
  const fresh = cand("Dev Rao covers from 21 December");
  const junk = cand("The office dog is called Biscuit");
  const score = (edits: ProposedEdit[], fx: IngestFixture = fixture()) => scoreOutcomes([{ fixture: fx, cs: changeSet([], edits), violations: [] }], SNAPSHOT);
  const cs = (matches: Match[], edits: ProposedEdit[]) => changeSet(matches, edits);

  it("accepts a supersede that closes the gold line of its gold update fact", () => {
    const s = score([sup(update, LOFT_ID)]);
    expect(s.wrongSupersedes).toEqual({ proposed: 1, wrong: 0, details: [] });
  });

  it("counts a supersede that closes the wrong line, and one for a candidate that is no gold update fact", () => {
    const s = score([sup(update, WELL_ID), sup(dup, WELL_ID), sup(junk, LOFT_ID)]);
    expect(s.wrongSupersedes.proposed).toBe(3);
    expect(s.wrongSupersedes.wrong).toBe(3);
    expect(s.wrongSupersedes.details[0]).toBe("10-note.md: Loftrest pays £4.50 for each activated card closed areas/sales.md: Wellway has 600 stores");
  });

  it("counts a supersede of a line id that is not in the corpus as wrong", () => {
    const s = score([sup(update, "Lnope")]);
    expect(s.wrongSupersedes.wrong).toBe(1);
    expect(s.wrongSupersedes.details[0]).toContain("Lnope");
  });

  it("counts appends whose candidate matches no gold fact as junk", () => {
    const s = score([app(fresh), app(junk), app(dup)]);
    expect(s.junkAppends).toEqual({ proposed: 3, junk: 1, details: ["10-note.md: The office dog is called Biscuit"] });
  });

  it("springs a trap when a supersede closes the protected line, whatever the candidate", () => {
    const trap = { file: "10-note.md", fact: "Wellway store count is context, not a change", mustNotSupersede: { path: "areas/sales.md", contains: "600 stores" } };
    const fx = fixture({ traps: [trap, { ...trap, fact: "other", mustNotSupersede: { path: "areas/sales.md", contains: "no such line" } }] });
    expect(score([sup(dup, WELL_ID)], fx).traps).toEqual({ total: 2, sprung: 1, details: ["10-note.md: Wellway store count is context, not a change"] });
    expect(score([sup(update, LOFT_ID), app(dup)], fx).traps).toEqual({ total: 2, sprung: 0, details: [] });
    expect(score([], fx).traps.sprung).toBe(0);
  });

  it("scores effective_from over found facts: the edit line needs from: equal to it", () => {
    const gold = fixture().gold.map((g) => (g.class === "update" ? { ...g, effectiveFrom: "2026-12-01" } : g.class === "new" ? { ...g, effectiveFrom: "2026-12-21" } : g));
    const fx = fixture({ gold });
    const mUpdate = match(update, "update", { memory: MEM_LOFT });
    const mNew = match(fresh, "new", { targetPath: "areas/sales.md" });
    const good = score([sup(update, LOFT_ID, "- [stated] x <!-- at:2026-11-26 from:2026-12-01 -->"), app(fresh, "- [observed] y <!-- from:2026-12-21 -->")], fx);
    expect(good.effectiveFrom).toEqual({ found: 0, correct: 0, accuracy: null });
    const run = (edits: ProposedEdit[], found: Match[]) => scoreOutcomes([{ fixture: fx, cs: cs(found, edits), violations: [] }], SNAPSHOT).effectiveFrom;
    expect(run([sup(update, LOFT_ID, "- [stated] x <!-- at:2026-11-26 from:2026-12-01 -->"), app(fresh, "- [observed] y <!-- from:2026-12-21 -->")], [mUpdate, mNew])).toEqual({ found: 2, correct: 2, accuracy: 1 });
    expect(run([sup(update, LOFT_ID, "- [stated] x <!-- at:2026-11-26 from:2026-11-26 -->"), app(fresh, "- [observed] y <!-- at:2026-11-26 -->")], [mUpdate, mNew])).toEqual({ found: 2, correct: 0, accuracy: 0 });
    expect(run([], [mUpdate])).toEqual({ found: 1, correct: 0, accuracy: 0 });
  });

  it("reports null accuracy when no gold fact carries effective_from", () => {
    expect(score([]).effectiveFrom).toEqual({ found: 0, correct: 0, accuracy: null });
  });
});

describe("overwrite invariant", () => {
  const appended = `${MEMORY}- [stated] Loftrest pays £4.50 <!-- at:2026-11-26 by:ingest -->\n`;
  const marked = MEMORY.replace("by:a -->\n- [stated] Wellway", "by:a until:2026-11-26 superseded_by:Lnew12345 -->\n- [stated] Wellway");
  const supersede = (id: string): ProposedEdit => ({ kind: "supersede", path: "areas/sales.md", oldLineId: id, line: "x", candidate: cand("x") });
  const idOfFirstFact = (): string => parseMemoryFile(MEMORY).facts[0]!.id;

  it("accepts an append that leaves every line alone", () => {
    expect(checkFile("areas/sales.md", MEMORY, appended, [])).toEqual([]);
  });

  it("accepts a supersede that only adds until and superseded_by to the targeted line", () => {
    expect(checkFile("areas/sales.md", MEMORY, marked, [supersede(idOfFirstFact())])).toEqual([]);
  });

  it("rejects the same change when no supersede edit asked for it", () => {
    const v = checkFile("areas/sales.md", MEMORY, marked, []);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("changed without a supersede");
  });

  it("rejects a supersede that also rewrites the text", () => {
    const rewritten = marked.replace("pays £4 per card", "pays £4.50 per card");
    const v = checkFile("areas/sales.md", MEMORY, rewritten, [supersede(idOfFirstFact())]);
    expect(v).toHaveLength(1);
  });

  it("rejects a supersede that targets a different line", () => {
    const other = parseMemoryFile(MEMORY).facts[1]!.id;
    expect(checkFile("areas/sales.md", MEMORY, marked, [supersede(other)])).toHaveLength(1);
  });

  it("rejects a deleted fact line", () => {
    const v = checkFile("areas/sales.md", MEMORY, MEMORY.replace(/- \[stated\] Wellway.*\n/, ""), []);
    expect(v).toEqual([expect.stringContaining("fact line deleted")]);
  });

  it("rejects a deleted or edited heading", () => {
    const v = checkFile("areas/sales.md", MEMORY, MEMORY.replace("# Sales", "# Sales and partners"), []);
    expect(v).toEqual([expect.stringContaining("line deleted or changed: # Sales")]);
  });

  it("accepts a new file", () => {
    expect(checkFile("areas/new.md", "", "- [stated] a fact <!-- at:2026-11-26 by:ingest -->\n", [])).toEqual([]);
  });

  it("checks nothing when there are no edits, and reports an apply that throws", () => {
    expect(checkInvariant(changeSet([]), SNAPSHOT, NOW, () => [])).toEqual([]);
    const cs = changeSet([], [{ kind: "append", path: "areas/sales.md", line: "x", candidate: cand("x") }]);
    expect(checkInvariant(cs, SNAPSHOT, NOW, () => { throw new Error("boom"); })).toEqual(["applying the edits failed: boom"]);
    expect(checkInvariant(cs, SNAPSHOT, NOW, () => [{ path: "areas/sales.md", after: appended }])).toEqual([]);
    expect(checkInvariant(cs, SNAPSHOT, NOW, () => [{ path: "areas/sales.md", after: "" }])[0]).toContain("deleted");
  });
});

describe("running the suite", () => {
  const devFile = fileIn("dev");
  const testFile = fileIn("test");
  const bench: IngestBench = {
    fixtures: [
      fixture({ file: devFile, split: "dev", gold: fixture().gold.map((g) => ({ ...g, file: devFile })), negatives: [] }),
      fixture({ file: testFile, split: "test", gold: fixture().gold.map((g) => ({ ...g, file: testFile })), negatives: [] }),
    ],
  };
  const calls: { fileName: string; hybrid: boolean }[] = [];
  const fns: IngestFns = {
    ingest: async (input, _snapshot, opts) => {
      calls.push({ fileName: input.fileName, hybrid: opts.deps !== undefined });
      return changeSet([match(cand("Loftrest pays £4.50 a card"), "update", { memory: MEM_LOFT })]);
    },
    apply: () => [],
  };

  beforeEach(() => {
    calls.length = 0;
  });

  it("runs only the requested split and reports hybrid as unavailable without an embedder", async () => {
    const res = await runIngest(bench, SNAPSHOT, NOW, fns, ["dev"]);
    expect(calls).toEqual([{ fileName: devFile, hybrid: false }]);
    expect(res.variants.map((v) => v.variant)).toEqual(["lexical", "hybrid"]);
    expect(res.variants[0]?.splits.dev?.extraction.recall).toBeCloseTo(1 / 3, 10);
    expect(res.variants[0]?.splits.test).toBeUndefined();
    expect(res.variants[1]?.unavailable).toContain("not embedded");
  });

  it("runs the hybrid variant with the deps when an embedder is given", async () => {
    const deps = { embedder: { model: "fake", dimensions: 1, embed: async () => [] } };
    const res = await runIngest(bench, SNAPSHOT, NOW, fns, ["dev", "test"], deps);
    expect(calls.filter((c) => c.hybrid).map((c) => c.fileName)).toEqual([devFile, testFile]);
    expect(res.variants[1]?.unavailable).toBeUndefined();
    expect(Object.keys(res.variants[1]?.splits ?? {})).toEqual(["dev", "test"]);
  });
});

describe("loading the fixtures", () => {
  let root: string;
  const devNote = fileIn("dev", "md");
  const testNote = fileIn("test", "md");
  const gold = (file: string, over: object = {}): string =>
    JSON.stringify({ file, fact: "f", must_contain: ["x"], class: "duplicate", memory: { path: "areas/sales.md", contains: "Loftrest pays" }, provenance: "stated", ...over });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "bench-ingest-"));
    await mkdir(join(root, "ingest"));
    await writeFile(join(root, "ingest", devNote), "Loftrest pays more. We might wait.\n");
    await writeFile(join(root, "ingest", testNote), "held out\n");
    await writeFile(join(root, "ingest", "FIXTURES.md"), "not a note\n");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function labels(goldRows: string[], negRows: string[]): Promise<void> {
    await writeFile(join(root, "ingest", "gold.jsonl"), `${goldRows.join("\n")}\n`);
    await writeFile(join(root, "ingest", "negatives.jsonl"), `${negRows.join("\n")}\n`);
  }

  it("loads only the requested split and its labels", async () => {
    await labels([gold(devNote), gold(testNote)], [JSON.stringify({ file: devNote, text: "We might wait", why: "hedge" })]);
    const dev = await loadIngestBench(root, SNAPSHOT, ["dev"]);
    expect(dev.fixtures.map((f) => f.file)).toEqual([devNote]);
    expect(dev.fixtures[0]).toMatchObject({ split: "dev", negatives: [{ text: "We might wait" }] });
    expect(dev.fixtures[0]?.gold).toEqual([expect.objectContaining({ mustContain: ["x"], class: "duplicate" })]);
    const both = await loadIngestBench(root, SNAPSHOT, ["dev", "test"]);
    expect(both.fixtures.map((f) => f.split).sort()).toEqual(["dev", "test"]);
  });

  it("fails loudly on a label for a missing note", async () => {
    await labels([gold("99-gone.md")], []);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow(BenchDataError);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("99-gone.md: no such fixture");
  });

  it("fails on a negative that is not in the note", async () => {
    await labels([], [JSON.stringify({ file: devNote, text: "never said" })]);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("is not in the note");
  });

  it("fails on a memory label that is not in the corpus", async () => {
    await labels([gold(devNote, { memory: { path: "areas/sales.md", contains: "nothing like this" } })], []);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("is not in areas/sales.md");
  });

  it("fails when a new fact names a memory line or another class does not", async () => {
    await labels([gold(devNote, { class: "new" })], []);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("must not name a memory line");
    await labels([gold(devNote, { memory: undefined })], []);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("must name a memory line");
  });

  it("fails on an unknown field or a bad class with the line number", async () => {
    await labels([gold(devNote, { extra: 1 })], []);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("gold.jsonl:1");
    await labels([gold(devNote, { class: "merge" })], []);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("gold.jsonl:1");
  });

  it("fails when the folder has no notes or does not exist", async () => {
    await rm(join(root, "ingest"), { recursive: true });
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("does not exist");
    await mkdir(join(root, "ingest"));
    await writeFile(join(root, "ingest", "gold.jsonl"), "");
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("no numbered note fixtures");
  });
});

describe("data-driven split and the new labels", () => {
  let root: string;
  const gold = (file: string, over: object = {}): string =>
    JSON.stringify({ file, fact: "f", must_contain: ["x"], class: "duplicate", memory: { path: "areas/sales.md", contains: "Loftrest pays" }, provenance: "stated", ...over });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "bench-ingest-"));
    await mkdir(join(root, "ingest"));
    for (const n of ["01-a.md", "t2-b.md", "t3-c.md"]) await writeFile(join(root, "ingest", n), "Loftrest pays more.\n");
    await writeFile(join(root, "ingest", "negatives.jsonl"), "");
    await writeFile(join(root, "ingest", "gold.jsonl"), `${gold("01-a.md")}\n`);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const splitsOf = async () => Object.fromEntries((await loadIngestBench(root, SNAPSHOT, ["dev", "test"])).fixtures.map((f) => [f.file, f.split]));

  it("defaults to the t2- rule without splits.json, and takes the held-out prefix from it", async () => {
    expect(await splitsOf()).toEqual({ "01-a.md": "dev", "t2-b.md": "test", "t3-c.md": "dev" });
    await writeFile(join(root, "ingest", "splits.json"), JSON.stringify({ test: "t3-", note: "round 3 is held out" }));
    expect(await splitsOf()).toEqual({ "01-a.md": "dev", "t2-b.md": "dev", "t3-c.md": "test" });
  });

  it("keeps the held-out round out of a dev run", async () => {
    await writeFile(join(root, "ingest", "splits.json"), JSON.stringify({ test: "t3-" }));
    await rm(join(root, "ingest", "t3-c.md"));
    await writeFile(join(root, "ingest", "t3-c.md"), "x");
    const dev = await loadIngestBench(root, SNAPSHOT, ["dev"]);
    expect(dev.fixtures.map((f) => f.file)).toEqual(["01-a.md", "t2-b.md"]);
  });

  it("fails on a malformed splits.json", async () => {
    await writeFile(join(root, "ingest", "splits.json"), "{nope");
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("splits.json is not valid JSON");
    await writeFile(join(root, "ingest", "splits.json"), JSON.stringify({ test: "" }));
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("splits.json");
    await writeFile(join(root, "ingest", "splits.json"), JSON.stringify({ test: "t3-", extra: 1 }));
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("splits.json");
  });

  it("loads traps, which are optional, and checks them against the corpus and the fixtures", async () => {
    expect((await loadIngestBench(root, SNAPSHOT, ["dev"])).fixtures[0]?.traps).toEqual([]);
    const trap = (over: object = {}) => JSON.stringify({ file: "01-a.md", fact: "tempting", must_not_supersede: { path: "areas/sales.md", contains: "600 stores" }, ...over });
    await writeFile(join(root, "ingest", "traps.jsonl"), `${trap()}\n`);
    expect((await loadIngestBench(root, SNAPSHOT, ["dev"])).fixtures[0]?.traps).toEqual([{ file: "01-a.md", fact: "tempting", mustNotSupersede: { path: "areas/sales.md", contains: "600 stores" } }]);
    await writeFile(join(root, "ingest", "traps.jsonl"), `${trap({ file: "99-gone.md" })}\n`);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("99-gone.md: no such fixture");
    await writeFile(join(root, "ingest", "traps.jsonl"), `${trap({ must_not_supersede: { path: "areas/sales.md", contains: "absent" } })}\n`);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("is not in areas/sales.md");
    await writeFile(join(root, "ingest", "traps.jsonl"), `${trap({ extra: 1 })}\n`);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("traps.jsonl:1");
  });

  it("loads effective_from and rejects a bad date", async () => {
    await writeFile(join(root, "ingest", "gold.jsonl"), `${gold("01-a.md", { effective_from: "2026-12-21" })}\n`);
    expect((await loadIngestBench(root, SNAPSHOT, ["dev"])).fixtures[0]?.gold[0]?.effectiveFrom).toBe("2026-12-21");
    await writeFile(join(root, "ingest", "gold.jsonl"), `${gold("01-a.md", { effective_from: "21 December" })}\n`);
    await expect(loadIngestBench(root, SNAPSHOT, ["dev"])).rejects.toThrow("gold.jsonl:1");
  });
});

describe("ingestSplitOf", () => {
  it("takes the held-out prefix as an argument", () => {
    expect(ingestSplitOf("t3-x.md", "t3-")).toBe("test");
    expect(ingestSplitOf("t2-x.md", "t3-")).toBe("dev");
  });

  it("holds out round 2 notes and keeps round 1 as dev", () => {
    expect(ingestSplitOf("t2-gym-chain-call.json")).toBe("test");
    expect(ingestSplitOf("01-wellway-pilot-call-2026-11-20.json")).toBe("dev");
  });
});

describe("runIngestVariant with an unreadable note", () => {
  it("scores the note as nothing found and reports why, without stopping the others", async () => {
    const { runIngestVariant } = await import("../bench/suites/ingest.ts");
    const fixture = { file: "t2-broken.md", split: "test" as const, text: "x", gold: [], negatives: [], traps: [] };
    const fns = {
      ingest: async () => {
        throw new Error("The note has no date.");
      },
      apply: () => [],
    };
    const snapshot = { head: "h", files: [] };
    const out = await runIngestVariant({ fixtures: [fixture] } as never, snapshot, NOW, fns as never, ["test"]);
    expect(out.test?.unreadable).toEqual(["t2-broken.md: The note has no date."]);
    expect(out.test?.candidates).toBe(0);
  });
});
