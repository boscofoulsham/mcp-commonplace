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
    const s = scoreOutcomes([{ fixture: fixture(), cs: changeSet(good), violations: [] }]);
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
    const s = scoreOutcomes([{ fixture: fixture(), cs: changeSet(matches), violations: [] }]);
    expect(s.extraction.tp).toBe(1);
    expect(s.extraction.fp).toBe(2);
    expect(s.extraction.precision).toBeCloseTo(1 / 3, 10);
    expect(s.extraction.recall).toBeCloseTo(1 / 3, 10);
    expect(s.negatives).toEqual({ total: 1, leaked: 1 });
    expect(s.missed).toEqual(["10-note.md: Wellway has 600 stores", "10-note.md: Cover starts 21 December"]);
  });

  it("makes a gold-matching candidate that also leaks a false positive but still finds the fact", () => {
    const fx = fixture({ negatives: [{ file: "10-note.md", text: "Loftrest pays £4.50 for each activated card maybe" }] });
    const s = scoreOutcomes([{ fixture: fx, cs: changeSet([good[0]!]), violations: [] }]);
    expect(s.extraction.recall).toBeCloseTo(1 / 3, 10);
    expect(s.extraction.tp).toBe(0);
    expect(s.negatives.leaked).toBe(1);
  });

  it("needs the right class and, for non-new facts, the right memory line", () => {
    const wrongClass = match(good[0]!.candidate, "contradiction", { memory: MEM_LOFT });
    const wrongLine = match(good[1]!.candidate, "duplicate", { memory: { ...MEM_WELL, path: "areas/other.md" } });
    const noLine = match(good[2]!.candidate, "new");
    const s = scoreOutcomes([{ fixture: fixture(), cs: changeSet([wrongClass, wrongLine, noLine]), violations: [] }]);
    expect(s.classification).toEqual({ found: 3, correct: 1, accuracy: 1 / 3 });
    expect(s.byClass.update).toEqual({ gold: 1, found: 1, correct: 0 });
    expect(s.byClass.duplicate.correct).toBe(0);
    expect(s.byClass.new.correct).toBe(1);
    expect(s.newTarget.correct).toBe(0);
  });

  it("scores provenance over found facts only", () => {
    const wrong = match(cand("Loftrest pays £4.50", { provenance: "observed" }), "update", { memory: MEM_LOFT });
    const s = scoreOutcomes([{ fixture: fixture(), cs: changeSet([wrong]), violations: [] }]);
    expect(s.provenance).toEqual({ found: 1, correct: 0, accuracy: 0 });
  });

  it("reports null, never zero, when there is nothing to divide by", () => {
    const s = scoreOutcomes([{ fixture: fixture({ gold: [], negatives: [] }), cs: changeSet([]), violations: [] }]);
    expect(s.extraction.precision).toBeNull();
    expect(s.extraction.recall).toBeNull();
    expect(s.classification.accuracy).toBeNull();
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

describe("ingestSplitOf", () => {
  it("holds out round 2 notes and keeps round 1 as dev", () => {
    expect(ingestSplitOf("t2-gym-chain-call.json")).toBe("test");
    expect(ingestSplitOf("01-wellway-pilot-call-2026-11-20.json")).toBe("dev");
  });
});
