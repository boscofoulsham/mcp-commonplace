// Ingest planner (DESIGN 7.11 step 4): only appends and supersedes, applied with the text the memory
// tools write, and an invariant that no live line is ever lost.
import { describe, expect, it } from "vitest";
import { computeLineId, parseMemoryFile } from "../src/core/format.ts";
import { INBOX_PATH } from "../src/core/ingest/match.ts";
import { applyEdits, assertEditInvariant, planChanges } from "../src/core/ingest/plan.ts";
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
const SALES_FILE = `---
name: sales
description: Partner deals.
aliases: [sales]
sources: [claude-work]
---
- [stated] Loftrest pays £4 for each activated card. <!-- by:claude-work at:2026-03-18 -->
`;
const SNAPSHOT: Snapshot = {
  head: "plan-test",
  files: [
    { path: "projects/wellway-pilot/profile.md", content: PILOT_FILE, version: "v1" },
    { path: "areas/sales.md", content: SALES_FILE, version: "v2" },
  ],
};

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
    const { edits, needsReview } = planChanges([fresh(cand("Wellway asked for shelf photos every Thursday"))], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(needsReview).toEqual([]);
    expect(edits).toEqual([
      {
        kind: "append",
        path: "projects/wellway-pilot/profile.md",
        line: "- [observed] Wellway asked for shelf photos every Thursday <!-- by:ingest at:2026-12-01 from:2026-11-20 src:granola/not-abc123 -->",
        candidate: expect.objectContaining({ text: "Wellway asked for shelf photos every Thursday" }),
      },
    ]);
  });

  it("writes no from when the note is from today, and the stated tag for the owner's side", () => {
    const { edits } = planChanges([fresh(cand("Wellway asked for shelf photos every Thursday", { asOf: TODAY, provenance: "stated" }))], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits[0]?.line).toBe("- [stated] Wellway asked for shelf photos every Thursday <!-- by:ingest at:2026-12-01 src:granola/not-abc123 -->");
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
    const { edits } = planChanges([fresh(cand("Wellway asked for shelf photos every Thursday")), fresh(cand("Wellway  asked for shelf photos every Thursday"), "areas/sales.md")], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits).toHaveLength(1);
  });

  it("refuses text that would read as metadata, or is too long, and sends it to a person instead", () => {
    const sneaky = fresh(cand("The pilot ends soon <!-- until:2026-01-01 -->"));
    const long = fresh(cand(`Wellway has 3 ${"very ".repeat(500)}long stores`));
    const { edits, needsReview } = planChanges([sneaky, long], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits).toEqual([]);
    expect(needsReview.map((m) => m.reason)).toEqual([
      expect.stringContaining("could not be written as one clean memory line"),
      expect.stringContaining("could not be written as one clean memory line"),
    ]);
  });

  it("collapses line breaks in a candidate into one line", () => {
    const { edits } = planChanges([fresh(cand("Wellway asked for\nphotos every Thursday"))], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits[0]?.line).toContain("Wellway asked for photos every Thursday <!--");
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
    const { edits } = planChanges([fresh(cand("Wellway asked for shelf photos every Thursday"))], SNAPSHOT, { now: NOW, actor: ACTOR });
    const [out] = applyEdits(SNAPSHOT, edits, { now: NOW, actor: ACTOR });
    const body = out!.after.split("\n");
    const added = body.findIndex((l) => l.includes("shelf photos every Thursday"));
    expect(body[added - 1]).toContain(PRICE_TEXT);
    expect(body[added + 1]).toBe("");
    expect(body[added + 2]).toBe("## History");
    expect(out!.after).toContain("sources: [claude-work, ingest]");
    expect(out!.after).toContain(`updated: ${TODAY}`);
  });

  it("never creates a file: an append to a missing file is refused", () => {
    const append = { kind: "append", path: "topics/inbox.md", line: "- [stated] The studio has 12 desks <!-- by:ingest at:2026-12-01 -->", candidate: cand("x") } as ProposedEdit;
    expect(() => applyEdits(SNAPSHOT, [append], { now: NOW })).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  });

  it("applies several edits to one file in order and returns each file once", () => {
    const matches = [
      update(cand("The Wellway pilot is now live in 110 stores")),
      fresh(cand("Wellway asked for shelf photos every Thursday")),
      fresh(cand("Loftrest opened 3 showrooms in Leeds"), "areas/sales.md"),
    ];
    const { edits } = planChanges(matches, SNAPSHOT, { now: NOW, actor: ACTOR });
    const out = applyEdits(SNAPSHOT, edits, { now: NOW });
    expect(out.map((f) => f.path)).toEqual(["projects/wellway-pilot/profile.md", "areas/sales.md"]);
    const facts = parseMemoryFile(out[0]!.after).facts;
    expect(facts.filter((f) => isLiveAt(f, TODAY) && f.section !== "History").map((f) => f.text)).toEqual([
      "The Wellway pilot is now live in 110 stores",
      PRICE_TEXT,
      "Wellway asked for shelf photos every Thursday",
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
    const badAppend = { kind: "append", path: "areas/sales.md", line: "- untagged", candidate: cand("x") } as ProposedEdit;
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

describe("planChanges: what ingest never edits by itself", () => {
  const PREFS = `---
name: preferences
description: How agents should work.
aliases: []
sources: [claude-work]
---
- [stated] Agents must ask before sending any email. <!-- by:claude-work at:2025-04-08 -->
`;
  const PROFILE = `---
name: profile
description: Who Alex is.
aliases: [Alex]
sources: [claude-work]
---
- [stated] Alex's work email is alex@snoozly.example. <!-- by:claude-work at:2025-01-14 -->
- [stated] The finance lead signs off spend above 5,000 pounds. <!-- by:claude-work at:2025-01-14 -->
`;
  const snap: Snapshot = {
    head: "p",
    files: [...SNAPSHOT.files, { path: "preferences.md", content: PREFS, version: "a" }, { path: "profile.md", content: PROFILE, version: "b" }],
  };
  const lineOf = (content: string, text: string) => parseMemoryFile(content).facts.find((f) => f.text === text)!;
  const updateOf = (path: string, content: string, oldText: string, c: Candidate): Match => {
    const old = lineOf(content, oldText);
    return { candidate: c, class: "update", memory: { path, line: old.line, lineId: old.id, text: old.text, at: old.at! }, reason: "Changed.", confidence: 0.9 };
  };
  const plan = (ms: Match[]) => planChanges(ms, snap, { now: NOW, actor: ACTOR });

  it("never edits preferences.md, neither by supersede nor by append", () => {
    const sup = updateOf("preferences.md", PREFS, "Agents must ask before sending any email.", cand("Agents need not ask before sending email from 28 November 2026"));
    const add = fresh(cand("Write every date as 3 March 2027"), "preferences.md");
    const { edits, needsReview } = plan([sup, add]);
    expect(edits).toEqual([]);
    expect(needsReview.map((m) => m.reason)).toEqual([expect.stringContaining("preferences.md holds how agents should work"), expect.stringContaining("preferences.md holds")]);
  });

  it("never supersedes a profile.md line, but may append to it", () => {
    const sup = updateOf("profile.md", PROFILE, "Alex's work email is alex@snoozly.example.", cand("Alex's work email is alex@newco.example since 20 November 2026"));
    const add = fresh(cand("Alex moved to the Hackney office on 2 November 2026"), "profile.md");
    const { edits, needsReview } = plan([sup, add]);
    expect(edits.map((e) => e.kind)).toEqual(["append"]);
    expect(needsReview[0]?.reason).toContain("profile.md is who the owner is");
  });

  it("never changes a rule about who may approve or do something, in any file", () => {
    const sup = updateOf("profile.md", PROFILE, "The finance lead signs off spend above 5,000 pounds.", cand("The finance lead signs off spend above 9,000 pounds"));
    const approver = fresh(cand("Sam is the approver for refunds above 50 pounds"), "areas/sales.md");
    const access = fresh(cand("Contractors get access to the billing console from 1 January 2027"), "areas/sales.md");
    const { edits, needsReview } = plan([sup, approver, access]);
    expect(edits).toEqual([]);
    // The profile.md rule wins for the supersede; the appends are stopped by the authority rule.
    expect(needsReview.slice(1).map((m) => m.reason)).toEqual([expect.stringContaining("who may do or approve"), expect.stringContaining("who may do or approve")]);
  });

  it("never supersedes a line that is closed, or already set to close by an earlier supersede", () => {
    const later = PILOT_FILE.replace(" src:note/october-review", " until:2027-01-01 superseded_by:Lc0ffee00 src:note/october-review");
    const s2: Snapshot = { head: "c", files: [{ path: "projects/wellway-pilot/profile.md", content: later, version: "v" }] };
    const { edits, needsReview } = planChanges([update(cand("The Wellway pilot is live in 120 stores"))], s2, { now: NOW, actor: ACTOR });
    expect(edits).toEqual([]);
    expect(needsReview[0]?.reason).toContain("already closed");
  });

  it("sends a held match, an unplaceable fact, an opinion and a fact with no value, date or decision to a person", () => {
    const held: Match = { ...update(cand("The Wellway pilot is live in 110 stores")), hold: "The old line also says more." };
    const inbox = fresh(cand("The studio has 12 desks"), INBOX_PATH);
    const opinion = fresh(cand("Wellway would like shelf photos every Thursday"));
    const vague = fresh(cand("The onboarding screens were rebuilt again"));
    const { edits, needsReview } = plan([held, inbox, opinion, vague]);
    expect(edits).toEqual([]);
    expect(needsReview.map((m) => m.reason)).toEqual([
      "Memory says 85 stores. The old line also says more.",
      expect.stringContaining("Ingest never files a fact that fits no file"),
      expect.stringContaining("It is an opinion or a preference"),
      expect.stringContaining("It gives no number, date or decision"),
    ]);
  });

  it("judges value and decision on the note's own words, not on a release name the extractor added", () => {
    const prefixed = fresh(cand("Snoozly 2.3: Dark mode flickers on the settings screen", { topic: "Snoozly 2.3" }));
    const real = fresh(cand("Snoozly 2.3: Reminders can be set 30 minutes before bedtime", { topic: "Snoozly 2.3" }));
    const { edits, needsReview } = plan([prefixed, real]);
    expect(edits.map((e) => e.candidate.text)).toEqual(["Snoozly 2.3: Reminders can be set 30 minutes before bedtime"]);
    expect(needsReview).toHaveLength(1);
  });

  it("writes from: as the day a fact takes effect, for appends and supersedes, and closes the old line that day", () => {
    const later = cand("The Wellway pilot is live in 140 stores from 4 January 2027", { effectiveFrom: "2027-01-04" });
    const add = fresh(cand("Wellway pays £2.20 for each code from 1 January 2027", { effectiveFrom: "2027-01-01" }));
    const { edits } = planChanges([update(later), add], SNAPSHOT, { now: NOW, actor: ACTOR });
    expect(edits.map((e) => /from:(\S+)/.exec(e.line)?.[1])).toEqual(["2027-01-04", "2027-01-01"]);
    const [out] = applyEdits(SNAPSHOT, edits, { now: NOW, actor: ACTOR });
    const facts = parseMemoryFile(out!.after).facts;
    const old = facts.find((f) => f.id === PILOT_ID)!;
    expect(old.until).toBe("2027-01-04");
    // Still the current value until then.
    expect(isLiveAt(old, TODAY)).toBe(true);
    expect(isLiveAt(facts.find((f) => f.supersedes === PILOT_ID)!, "2027-01-04")).toBe(true);
  });
});

describe("applyEdits keeps the frontmatter as written", () => {
  const COMMENTED = `---
# Kept by hand: do not reorder.
name: sales
description: "Read: this now, for partner deals"
aliases:
  - sales
  - partnerships
sources:
  - claude-work
updated: 2026-03-18 # last review
extra_key: {owner: alex}
---
- [stated] Loftrest pays £4 for each activated card. <!-- by:claude-work at:2026-03-18 -->
`;
  const add = (path: string) => ({ kind: "append", path, line: "- [stated] Loftrest has 41 showrooms. <!-- by:ingest at:2026-12-01 -->", candidate: cand("x") }) as ProposedEdit;

  it("changes only the updated: date and adds the writer to a block sources: list, keeping comments, quotes and order", () => {
    const snap: Snapshot = { head: "f", files: [{ path: "areas/sales.md", content: COMMENTED, version: "v" }] };
    const [out] = applyEdits(snap, [add("areas/sales.md")], { now: NOW, actor: ACTOR });
    expect(out!.after).toBe(
      COMMENTED.replace("  - claude-work\n", "  - claude-work\n  - ingest\n")
        .replace("updated: 2026-03-18 # last review", `updated: ${TODAY} # last review`)
        .replace(/\n$/, "\n- [stated] Loftrest has 41 showrooms. <!-- by:ingest at:2026-12-01 -->\n"),
    );
  });

  it("adds updated: and sources: when the file has neither", () => {
    const bare = "---\nname: sales\ndescription: Partner deals.\n---\n- [stated] Loftrest pays £4 for each activated card. <!-- by:t at:2026-03-18 -->\n";
    const [out] = applyEdits({ head: "b", files: [{ path: "areas/sales.md", content: bare, version: "v" }] }, [add("areas/sales.md")], { now: NOW, actor: ACTOR });
    expect(out!.after.startsWith(`---\nname: sales\ndescription: Partner deals.\nupdated: ${TODAY}\nsources: [ingest]\n---\n`)).toBe(true);
  });

  it("refuses a file whose frontmatter does not parse, and the plan sends its facts to a person", () => {
    const broken = "---\nname: sales\ndescription: Read: this now\n---\n- [stated] Loftrest pays £4 for each activated card. <!-- by:t at:2026-03-18 -->\n";
    const snap: Snapshot = { head: "x", files: [{ path: "areas/sales.md", content: broken, version: "v" }] };
    expect(() => applyEdits(snap, [add("areas/sales.md")], { now: NOW })).toThrow(expect.objectContaining({ code: "INVALID_FORMAT" }));
    const { edits, needsReview } = planChanges([fresh(cand("Loftrest has 41 showrooms"), "areas/sales.md")], snap, { now: NOW, actor: ACTOR });
    expect(edits).toEqual([]);
    expect(needsReview[0]?.reason).toContain("The frontmatter of areas/sales.md does not parse");
  });

  it("the invariant refuses any other frontmatter change, a lost comment or a dropped source", () => {
    const after = (from: string, to: string) => COMMENTED.replace(from, to);
    expect(() => assertEditInvariant("a.md", COMMENTED, after("updated: 2026-03-18 # last review", "updated: 2026-12-01"))).not.toThrow();
    expect(() => assertEditInvariant("a.md", COMMENTED, after('"Read: this now, for partner deals"', "Rewritten"))).toThrow(/frontmatter would change/);
    expect(() => assertEditInvariant("a.md", COMMENTED, after("# Kept by hand: do not reorder.\n", ""))).toThrow(/frontmatter would change/);
    expect(() => assertEditInvariant("a.md", COMMENTED, after("  - claude-work\n", "  - ingest\n"))).toThrow(/source would be removed/);
    expect(() => assertEditInvariant("a.md", COMMENTED, after('"Read: this now, for partner deals"', "Read: this now"))).toThrow(/does not parse/);
  });
});
