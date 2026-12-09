// Ingest planner (DESIGN 7.11 step 4): only appends and supersedes, applied with the text the memory
// tools write, and an invariant that no live line is ever lost.
import { describe, expect, it } from "vitest";
import { computeLineId, parseMemoryFile } from "../src/core/format.ts";
import { applyEdits, assertEditInvariant, NEW_FILE_DESCRIPTION, planChanges } from "../src/core/ingest/plan.ts";
import type { Candidate, Match, ProposedEdit } from "../src/core/ingest/types.ts";
import { isLiveAt } from "../src/core/temporal.ts";
import { TOOLS } from "../src/core/tools.ts";
import { MemoryError, type Snapshot, type ToolContext } from "../src/core/types.ts";
import { InMemoryStore } from "../src/store/memory.ts";

const NOW = new Date("2026-12-01T12:00:00Z");
const TODAY = "2026-12-01";
const ACTOR = "ingest";

const PILOT_TEXT = "The Wellway pilot is live in 85 stores.";
const PILOT_LINE = `- [stated] ${PILOT_TEXT} <!-- by:claude-work at:2026-10-19 key:wellway-pilot.store-count src:note/october-review -->`;
const PILOT_ID = computeLineId(PILOT_TEXT, "2026-10-19");
const PRICE_TEXT = "Wellway pays £2.50 for each activated code.";

const PILOT_FILE = `---
name: wellway-pilot
description: The Wellway pharmacy pilot.
aliases: [Wellway]
sources: [claude-work]
updated: 2026-10-19
---
Intro paragraph about the pilot.

${PILOT_LINE}
- [stated] ${PRICE_TEXT} <!-- by:claude-work at:2026-09-30 -->

## History
- [stated] The pilot was first planned for 6 stores. <!-- by:claude-work at:2026-01-10 -->
`;
const SNAPSHOT: Snapshot = { head: "plan-test", files: [{ path: "projects/wellway-pilot/profile.md", content: PILOT_FILE, version: "v1" }] };

function cand(text: string, opts: Partial<Candidate> = {}): Candidate {
  return { text, provenance: "observed", source: "granola/not-abc123", asOf: "2026-11-20", origin: { part: "section", label: "Recap", quote: text }, ...opts };
}

function update(c: Candidate, lineId = PILOT_ID, confidence = 0.8): Match {
  return {
    candidate: c,
    class: "update",
    memory: { path: "projects/wellway-pilot/profile.md", line: 10, lineId, text: PILOT_TEXT, at: "2026-10-19" },
    reason: "Memory says 85 stores.",
    confidence,
  };
}

function fresh(c: Candidate, targetPath = "projects/wellway-pilot/profile.md"): Match {
  return { candidate: c, class: "new", targetPath, reason: "Nothing in memory says this.", confidence: 0.7 };
}

describe("planChanges", () => {
  it("appends a new fact with tag, by, at, from (the earlier note date) and src", () => {
    const { edits, needsReview } = planChanges([fresh(cand("Wellway asked for weekly shelf photos"))], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(needsReview).toEqual([]);
    expect(edits).toEqual([
      {
        kind: "append",
        path: "projects/wellway-pilot/profile.md",
        line: "- [observed] Wellway asked for weekly shelf photos <!-- by:ingest at:2026-12-01 from:2026-11-20 src:granola/not-abc123 -->",
        candidate: expect.objectContaining({ text: "Wellway asked for weekly shelf photos" }),
      },
    ]);
  });

  it("writes no from when the note is from today, and the stated tag for the owner's side", () => {
    const { edits } = planChanges([fresh(cand("Wellway asked for weekly shelf photos", { asOf: TODAY, provenance: "stated" }))], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits[0]?.line).toBe("- [stated] Wellway asked for weekly shelf photos <!-- by:ingest at:2026-12-01 src:granola/not-abc123 -->");
  });

  it("supersedes for an update, with a new line memory_supersede accepts (from the note date, no key or link)", () => {
    const { edits } = planChanges([update(cand("The Wellway pilot is now live in 110 stores"))], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits).toEqual([
      {
        kind: "supersede",
        path: "projects/wellway-pilot/profile.md",
        oldLineId: PILOT_ID,
        line: "- [observed] The Wellway pilot is now live in 110 stores <!-- by:ingest at:2026-12-01 from:2026-11-20 src:granola/not-abc123 -->",
        candidate: expect.anything(),
      },
    ]);
  });

  it("makes no edit for a duplicate and sends contradictions to a person", () => {
    const dup: Match = { ...fresh(cand("dup")), class: "duplicate", targetPath: undefined, memory: update(cand("x")).memory };
    const contra: Match = { ...update(cand("The Wellway pilot is live in 110 stores")), class: "contradiction" };
    const { edits, needsReview } = planChanges([dup, contra], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits).toEqual([]);
    expect(needsReview).toEqual([contra]);
  });

  it("keeps the newest of two updates to the same line and sends the other to review", () => {
    const older = update(cand("The Wellway pilot is live in 100 stores", { asOf: "2026-11-10" }), PILOT_ID, 0.9);
    const newer = update(cand("The Wellway pilot is live in 110 stores", { asOf: "2026-11-20" }), PILOT_ID, 0.6);
    const { edits, needsReview } = planChanges([older, newer], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits.map((e) => e.candidate.text)).toEqual(["The Wellway pilot is live in 110 stores"]);
    expect(needsReview).toHaveLength(1);
    expect(needsReview[0]?.candidate.text).toBe("The Wellway pilot is live in 100 stores");
    expect(needsReview[0]?.reason).toContain("Another fact from this note (dated 2026-11-20) also updates this line");
  });

  it("breaks a same-date tie between two updates by confidence", () => {
    const weak = update(cand("The Wellway pilot is live in 100 stores"), PILOT_ID, 0.6);
    const sure = update(cand("The Wellway pilot is live in 110 stores"), PILOT_ID, 0.9);
    const { edits } = planChanges([weak, sure], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits.map((e) => e.candidate.text)).toEqual(["The Wellway pilot is live in 110 stores"]);
  });

  it("writes the same fact once even when it is proposed twice", () => {
    const { edits } = planChanges([fresh(cand("Wellway asked for shelf photos")), fresh(cand("Wellway  asked for shelf photos"), "areas/sales.md")], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits).toHaveLength(1);
  });

  it("refuses text that would read as metadata, or is too long, and sends it to a person instead", () => {
    const sneaky = fresh(cand("The pilot ends soon <!-- until:2026-01-01 -->"));
    const long = fresh(cand(`Wellway ${"very ".repeat(500)}long`));
    const { edits, needsReview } = planChanges([sneaky, long], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits).toEqual([]);
    expect(needsReview.map((m) => m.reason)).toEqual([
      expect.stringContaining("could not be written as one clean memory line"),
      expect.stringContaining("could not be written as one clean memory line"),
    ]);
  });

  it("collapses line breaks in a candidate into one line", () => {
    const { edits } = planChanges([fresh(cand("Wellway asked for\nweekly photos"))], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits[0]?.line).toContain("Wellway asked for weekly photos <!--");
  });

  it("does not supersede when today's new line already exists (memory_supersede would refuse)", () => {
    const text = "The Wellway pilot is live in 110 stores";
    const snap: Snapshot = {
      head: "x",
      files: [{ path: "projects/wellway-pilot/profile.md", content: `${PILOT_FILE}- [stated] ${text} <!-- by:t at:${TODAY} -->\n`, version: "v" }],
    };
    const { edits, needsReview } = planChanges([update(cand(text))], snap, { now: NOW, actor: ACTOR });
    expect(edits).toEqual([]);
    expect(needsReview[0]?.reason).toContain("already has this exact line written today");
  });

  it("sends an update without a memory line, or a new fact without a file, to review", () => {
    const noMemory: Match = { ...update(cand("a fact with 3 values")), memory: undefined };
    const noTarget: Match = { ...fresh(cand("another fact")), targetPath: undefined };
    const { edits, needsReview } = planChanges([noMemory, noTarget], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits).toEqual([]);
    expect(needsReview).toHaveLength(2);
  });
});

async function runSupersedeTool(newLine: string, from: string): Promise<string> {
  const store = new InMemoryStore();
  await store.seed({ "projects/wellway-pilot/profile.md": PILOT_FILE });
  const ctx: ToolContext = { store, actor: { client: ACTOR, user: "alex" }, now: () => NOW };
  const tool = TOOLS.find((t) => t.name === "memory_supersede")!;
  await tool.handler(ctx, { path: "projects/wellway-pilot/profile.md", line_id: PILOT_ID, new_line: newLine, from });
  return (await store.get("projects/wellway-pilot/profile.md"))!.content;
}

describe("applyEdits", () => {
  const supersede = (): ProposedEdit[] => planChanges([update(cand("The Wellway pilot is now live in 110 stores"))], SNAPSHOT, { now: NOW, actor: ACTOR }).edits;

  it("writes exactly what memory_supersede writes, except that it keeps src:", async () => {
    const [edit] = supersede();
    const [out] = applyEdits(SNAPSHOT, [edit!], { now: NOW, actor: ACTOR });
    const toolText = await runSupersedeTool(edit!.line, "2026-11-20");
    const dropSrc = (t: string): string => t.replace(/ src:\S+/g, "");
    expect(dropSrc(out!.after)).toBe(dropSrc(toolText));
    expect(out!.after).toContain("superseded_by:");
    expect(out!.after).toContain(`${PILOT_TEXT} <!-- by:claude-work at:2026-10-19 key:wellway-pilot.store-count until:2026-11-20 superseded_by:`);
    expect(out!.after).toMatch(/src:note\/october-review -->\n- \[observed\] The Wellway pilot is now live in 110 stores <!-- by:ingest at:2026-12-01 key:wellway-pilot.store-count from:2026-11-20 supersedes:L[0-9a-f]{8} src:granola\/not-abc123 -->/);
    expect(out!.before).toBe(PILOT_FILE);
  });

  it("leaves a valid version chain: the old line ends when the new one starts", () => {
    const [out] = applyEdits(SNAPSHOT, supersede(), { now: NOW, actor: ACTOR });
    const facts = parseMemoryFile(out!.after).facts;
    const old = facts.find((f) => f.id === PILOT_ID)!;
    const next = facts.find((f) => f.supersedes === PILOT_ID)!;
    expect(old.supersededBy).toBe(next.id);
    expect(old.until).toBe("2026-11-20");
    expect(next.from).toBe("2026-11-20");
    expect(isLiveAt(old, TODAY)).toBe(false);
    expect(isLiveAt(next, TODAY)).toBe(true);
    expect(isLiveAt(old, "2026-11-19")).toBe(true);
  });

  it("appends before the History section and stamps updated and sources", () => {
    const { edits } = planChanges([fresh(cand("Wellway asked for weekly shelf photos"))], SNAPSHOT, { now: NOW, actor: ACTOR });
    const [out] = applyEdits(SNAPSHOT, edits, { now: NOW, actor: ACTOR });
    const body = out!.after.split("\n");
    const added = body.findIndex((l) => l.includes("weekly shelf photos"));
    expect(body[added - 1]).toContain(PRICE_TEXT);
    expect(body[added + 1]).toBe("");
    expect(body[added + 2]).toBe("## History");
    expect(out!.after).toContain("sources: [claude-work, ingest]");
    expect(out!.after).toContain(`updated: ${TODAY}`);
  });

  it("creates a file that does not exist yet (the inbox) with a name and a description", () => {
    const { edits } = planChanges([fresh(cand("The kettle is broken"), "topics/inbox.md")], SNAPSHOT, { now: NOW, actor: ACTOR });
    const [out] = applyEdits(SNAPSHOT, edits, { now: NOW, actor: ACTOR });
    expect(out!.path).toBe("topics/inbox.md");
    expect(out!.before).toBe("");
    const parsed = parseMemoryFile(out!.after);
    expect(parsed.frontmatter).toMatchObject({ name: "inbox", description: NEW_FILE_DESCRIPTION, sources: [ACTOR], updated: TODAY });
    expect(parsed.facts.map((f) => f.text)).toEqual(["The kettle is broken"]);
  });

  it("applies several edits to one file in order and returns each file once", () => {
    const matches = [update(cand("The Wellway pilot is now live in 110 stores")), fresh(cand("Wellway asked for weekly shelf photos")), fresh(cand("The kettle is broken"), "topics/inbox.md")];
    const { edits } = planChanges(matches, SNAPSHOT, { now: NOW, actor: ACTOR });
    const out = applyEdits(SNAPSHOT, edits, { now: NOW });
    expect(out.map((f) => f.path)).toEqual(["projects/wellway-pilot/profile.md", "topics/inbox.md"]);
    const facts = parseMemoryFile(out[0]!.after).facts;
    expect(facts.filter((f) => isLiveAt(f, TODAY) && f.section !== "History").map((f) => f.text)).toEqual([
      "The Wellway pilot is now live in 110 stores",
      PRICE_TEXT,
      "Wellway asked for weekly shelf photos",
    ]);
    // Without an actor option, sources still name the writer from the lines' by:.
    expect(out[0]!.after).toContain("sources: [claude-work, ingest]");
  });

  it("refuses edits that no longer fit memory, and paths outside memory", () => {
    const [edit] = supersede();
    const gone = { ...edit!, oldLineId: "Ldeadbeef" } as ProposedEdit;
    expect(() => applyEdits(SNAPSHOT, [gone], { now: NOW })).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
    expect(() => applyEdits(SNAPSHOT, [edit!, edit!], { now: NOW })).toThrow(/already closed/);
    const missingFile = { ...edit!, path: "areas/missing.md" } as ProposedEdit;
    expect(() => applyEdits(SNAPSHOT, [missingFile], { now: NOW })).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
    const evals = { kind: "append", path: "evals/reports/2026-w48.md", line: "- [observed] x <!-- by:a at:2026-12-01 -->", candidate: cand("x") } as ProposedEdit;
    expect(() => applyEdits(SNAPSHOT, [evals], { now: NOW })).toThrow(expect.objectContaining({ code: "INVALID_PATH" }));
  });

  it("refuses a hand-made edit whose new line is not a plain fact or starts before the old one", () => {
    const [edit] = supersede();
    const closed = { ...edit!, line: "- [stated] x <!-- by:a at:2026-12-01 until:2026-12-02 -->" } as ProposedEdit;
    expect(() => applyEdits(SNAPSHOT, [closed], { now: NOW })).toThrow(MemoryError);
    const early = { ...edit!, line: "- [stated] x <!-- by:a at:2026-12-01 from:2026-10-01 -->" } as ProposedEdit;
    expect(() => applyEdits(SNAPSHOT, [early], { now: NOW })).toThrow(/not after the old line/);
    const badAppend = { kind: "append", path: "topics/inbox.md", line: "- untagged", candidate: cand("x") } as ProposedEdit;
    expect(() => applyEdits(SNAPSHOT, [badAppend], { now: NOW })).toThrow(/not a plain tagged fact/);
  });

  it("refuses to grow a file past the size limit", () => {
    const lines = Array.from({ length: 40 }, (_, i) => fresh(cand(`Fact number ${i} ${"padding ".repeat(200)}`)));
    const { edits } = planChanges(lines, SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(() => applyEdits(SNAPSHOT, edits, { now: NOW })).toThrow(expect.objectContaining({ code: "TOO_LARGE" }));
  });
});

describe("assertEditInvariant", () => {
  const before = PILOT_FILE;
  const closed = PILOT_LINE.replace(" src:", ` until:2026-11-20 superseded_by:Lc0ffee00 src:`);
  const successor = "- [stated] The pilot is in 110 stores. <!-- by:ingest at:2026-12-01 id:Lc0ffee00 key:wellway-pilot.store-count from:2026-11-20 supersedes:" + PILOT_ID + " -->";

  it("accepts appends and a valid supersede", () => {
    const after = before.replace(PILOT_LINE, `${closed}\n${successor}`).replace("## History", "- [stated] A new fact. <!-- by:a at:2026-12-01 -->\n\n## History");
    expect(() => assertEditInvariant("p.md", before, after)).not.toThrow();
  });

  it("refuses a deleted fact line", () => {
    expect(() => assertEditInvariant("p.md", before, before.replace(`${PILOT_LINE}\n`, ""))).toThrow(/deleted or reworded/);
  });

  it("refuses a reworded fact line", () => {
    expect(() => assertEditInvariant("p.md", before, before.replace("85 stores", "86 stores"))).toThrow(/deleted or reworded/);
  });

  it("refuses closing a line without a successor that points back", () => {
    expect(() => assertEditInvariant("p.md", before, before.replace(PILOT_LINE, closed))).toThrow(/valid supersede/);
    const wrongBack = successor.replace(`supersedes:${PILOT_ID}`, "supersedes:L12345678");
    expect(() => assertEditInvariant("p.md", before, before.replace(PILOT_LINE, `${closed}\n${wrongBack}`))).toThrow(/valid supersede/);
  });

  it("refuses a successor that starts on another day or drops the key", () => {
    const late = successor.replace("from:2026-11-20", "from:2026-11-21");
    expect(() => assertEditInvariant("p.md", before, before.replace(PILOT_LINE, `${closed}\n${late}`))).toThrow(/valid supersede/);
    const keyless = successor.replace(" key:wellway-pilot.store-count", "");
    expect(() => assertEditInvariant("p.md", before, before.replace(PILOT_LINE, `${closed}\n${keyless}`))).toThrow(/valid supersede/);
  });

  it("refuses any other metadata change, such as a new by: or a dropped src:", () => {
    expect(() => assertEditInvariant("p.md", before, before.replace("by:claude-work at:2026-10-19", "by:someone at:2026-10-19"))).toThrow(/valid supersede/);
    const noSrc = closed.replace(" src:note/october-review", "");
    expect(() => assertEditInvariant("p.md", before, before.replace(PILOT_LINE, `${noSrc}\n${successor}`))).toThrow(/valid supersede/);
  });

  it("refuses a new line written already closed", () => {
    const after = before.replace("## History", "- [stated] Born closed. <!-- by:a at:2026-12-01 until:2026-12-01 -->\n\n## History");
    expect(() => assertEditInvariant("p.md", before, after)).toThrow(/already closed/);
  });

  it("refuses a deleted heading or paragraph", () => {
    expect(() => assertEditInvariant("p.md", before, before.replace("## History\n", ""))).toThrow(/deleted or changed/);
    expect(() => assertEditInvariant("p.md", before, before.replace("Intro paragraph about the pilot.", "Changed."))).toThrow(/deleted or changed/);
  });

  it("allows any open line to be closed by a valid supersede, but never a closed line to be closed again", () => {
    const histLine = "- [stated] The pilot was first planned for 6 stores. <!-- by:claude-work at:2026-01-10 -->";
    const histId = computeLineId("The pilot was first planned for 6 stores.", "2026-01-10");
    const reclosed = before.replace(histLine, `- [stated] The pilot was first planned for 6 stores. <!-- by:claude-work at:2026-01-10 until:2026-02-01 superseded_by:Lc0ffee01 -->\n- [stated] Planned for 7. <!-- by:a at:2026-12-01 id:Lc0ffee01 from:2026-02-01 supersedes:${histId} -->`);
    expect(() => assertEditInvariant("p.md", before, reclosed)).not.toThrow();
    // A line that was already closed may not be closed again with a different successor.
    const twice = reclosed.replace("superseded_by:Lc0ffee01", "superseded_by:Lc0ffee02");
    expect(() => assertEditInvariant("p.md", reclosed, twice)).toThrow(/valid supersede/);
  });
});
