import { describe, expect, it } from "vitest";
import { code, renderIngestReport } from "../src/core/ingest/report.ts";
import type { Candidate, ChangeSet, Match, ProposedEdit, Skipped } from "../src/core/ingest/types.ts";

const HEALTH = "Her leave is for treatment of severe depression and anxiety";
const HOSTILE = "@octocat <details open><summary>x</summary> <img src=https://evil.example/p.png> [click](https://evil.example) `tick`";

function cand(text: string, label: string, quote = text): Candidate {
  return { text, provenance: "observed", source: "note/x", asOf: "2026-11-26", origin: { part: "section", label, quote } };
}

function match(c: Candidate, over: Partial<Match> = {}): Match {
  return { candidate: c, class: "new", targetPath: "areas/sales.md", reason: "Nothing in memory says this.", confidence: 1, ...over };
}

function changeSet(over: Partial<ChangeSet> = {}): ChangeSet {
  return { note: { format: "granola-api", sourceId: "granola/not-x", title: "Call", date: "2026-11-26" }, matches: [], skipped: [], edits: [], needsReview: [], ...over };
}

/** A change set with one append, one supersede and one review item, all labelled with `label`. */
function labelled(label: string): ChangeSet {
  const a = cand("Cover starts 21 December", label);
  const u = cand("Loftrest now pays 4.50", label);
  const r = cand("The pilot ends in March", label);
  const ma = match(a);
  const mu = match(u, { class: "update", memory: { path: "areas/sales.md", line: 7, lineId: "Lx", text: "Loftrest pays 4" } });
  const mr = match(r, { class: "contradiction", confidence: 0.6, memory: { path: "areas/sales.md", line: 9, lineId: "Lz", text: "The pilot ends in February" } });
  const edits: ProposedEdit[] = [
    { kind: "append", path: "areas/sales.md", line: "- [observed] Cover starts 21 December", candidate: a },
    { kind: "supersede", path: "areas/sales.md", oldLineId: "Lx", line: "- [observed] Loftrest now pays 4.50", candidate: u },
  ];
  return changeSet({ matches: [ma, mu, mr], edits, needsReview: [mr] });
}

/** Every line that mentions the hostile label must hold it only inside a code span. */
function outsideCode(text: string): string {
  return text.replace(/(`+)[^`]([\s\S]*?[^`])?\1(?!`)/g, "").replace(/`+[^`\n]*`+/g, "");
}

describe("every note-derived string is a code span", () => {
  it("wraps hostile section headings and speaker labels, so no mention, tag, image or link is live", () => {
    for (const mode of ["dry-run", "pull-request"] as const) {
      const text = renderIngestReport(labelled(HOSTILE), { mode });
      const bare = text.split("\n").filter((l) => l.includes("From the note")).map(outsideCode).join("\n");
      expect(bare, mode).not.toMatch(/@octocat|<|\]\(|evil\.example/);
      expect(text.match(/From the note \(/g)?.length).toBe(3);
      // The label's own backticks sit inside a longer fence.
      expect(text).toContain(code(HOSTILE, 80));
    }
  });

  it("keeps a <details open> heading from reaching the page as HTML", () => {
    const text = renderIngestReport(labelled("<details open>"), { mode: "pull-request" });
    expect(text).toContain("From the note (`<details open>`)");
    expect(outsideCode(text)).not.toContain("<details");
  });

  it("wraps a Granola speaker name with HTML, a title, a source id and paths", () => {
    const cs = labelled("Fiona <img src=x onerror=alert(1)>");
    cs.note.title = "Call with @octocat <b>now</b>";
    cs.note.sourceId = "granola/not`x@octocat";
    const text = renderIngestReport(cs, { mode: "pull-request" });
    expect(text.split("\n")[0]).toBe("# What memory would learn from `Call with @octocat <b>now</b>`");
    expect(text).toContain("Source: ``granola/not`x@octocat`` (");
    expect(outsideCode(text)).not.toMatch(/@octocat|<img|<b>/);
  });

  it("wraps the matcher's reasons, which quote the note", () => {
    const cs = labelled("Recap");
    cs.matches[0] = match(cs.matches[0]!.candidate, { reason: "Matches @octocat <img src=x>" });
    expect(renderIngestReport(cs, { mode: "pull-request" })).toContain("Why: `Matches @octocat <img src=x>`");
  });

  it("falls back to the part name for an empty label and codes an odd date", () => {
    const cs = labelled("   ");
    cs.note.date = "soon <b>";
    const text = renderIngestReport(cs, { mode: "dry-run" });
    expect(text).toContain("From the note (section)");
    expect(text).toContain("`soon <b>`");
  });
});

describe("skipped passages", () => {
  const skipped: Skipped[] = [
    { text: HEALTH, kind: "duplicate-in-note" },
    { text: "We might try demo days", kind: "hedge" },
    { text: "Sam to send the report", kind: "action-item" },
  ];

  it("never quotes a skipped passage in a pull request: counts and reasons only", () => {
    const text = renderIngestReport(changeSet({ skipped }), { mode: "pull-request" });
    expect(text).not.toMatch(/depression|anxiety|demo days|send the report/);
    expect(text).toContain("- Said twice in the note: 1.");
    expect(text).toContain("- Hedges, maybes and things no longer true: 1.");
    expect(text).toContain("- Action items: 1.");
  });

  it("quotes a skipped passage in a dry run only when it passes the strict privacy scan", () => {
    const text = renderIngestReport(changeSet({ skipped }), { mode: "dry-run" });
    expect(text).not.toMatch(/depression|anxiety/);
    expect(text).toContain("- Said twice in the note (1): 1 not shown.");
    expect(text).toContain("- Hedges, maybes and things no longer true (1): `We might try demo days`.");
    expect(text).toContain("- Action items (1): `Sam to send the report`.");
  });

  it("counts what it hides next to what it shows", () => {
    const many: Skipped[] = [
      { text: HEALTH, kind: "hedge" },
      ...["One thing", "Two things", "Three things", "Four things"].map((text) => ({ text, kind: "hedge" as const })),
    ];
    const text = renderIngestReport(changeSet({ skipped: many }), { mode: "dry-run" });
    expect(text).toContain("- Hedges, maybes and things no longer true (5): `One thing`; `Two things`; `Three things`; and 1 more, 1 not shown.");
  });
});
