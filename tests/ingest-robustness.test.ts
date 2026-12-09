// Ingest robustness (DESIGN 7.11): notes written in forms the benchmark notes do not use (dates in any
// common written form, saved emails, transcripts labelled by first name), second-hand reports, and the
// rules that keep talk, prose and background from being written into memory by themselves.
// Every note here is invented for these tests.
import { describe, expect, it } from "vitest";
import { DeterministicExtractor } from "../src/core/ingest/extract.ts";
import { isHearsay, isNotCurrent, isSmallTalk } from "../src/core/ingest/extract-rules.ts";
import { ingestNote, memoryOwner } from "../src/core/ingest/index.ts";
import { matchCandidates } from "../src/core/ingest/match.ts";
import { detectFormat, parseNote } from "../src/core/ingest/parse.ts";
import { readEmailHeader } from "../src/core/ingest/parse-email.ts";
import { headerDate, leadingDate, matchDate, readAttendees } from "../src/core/ingest/parse-text.ts";
import { planChanges } from "../src/core/ingest/plan.ts";
import type { Candidate, Match, NoteDoc } from "../src/core/ingest/types.ts";
import { MemoryError, type Snapshot, type StoredFile } from "../src/core/types.ts";

const NOW = new Date("2026-12-09T12:00:00Z");
const parse = (text: string, fileName = "note.md") => parseNote(text, fileName, { now: NOW });

function file(path: string, aliases: string[], body: string[]): StoredFile {
  const name = path.split("/").pop()!.replace(/\.md$/, "");
  return { path, content: `---\nname: ${name}\ndescription: Test file.\naliases: [${aliases.join(", ")}]\nsources: [t]\n---\n${body.join("\n")}\n`, version: `v-${path}` };
}

const SNAPSHOT: Snapshot = {
  head: "robustness",
  files: [
    file("profile.md", ["Alex Example", "Alex", "me"], ["- [stated] Alex Example runs Snoozly Ltd. <!-- by:t at:2025-01-01 -->"]),
    file("projects/bedline-trial/profile.md", ["Bedline trial", "Bedline"], [
      "- [stated] The Bedline trial runs in 30 showrooms. <!-- by:t at:2026-10-01 -->",
      "- [stated] Bedline pays £3 for each activated card. <!-- by:t at:2026-10-01 -->",
    ]),
    file("areas/competitors.md", ["competitors"], ["- [stated] Quillby charges £7.99 per month for its Plus plan. <!-- by:t at:2026-09-01 -->"]),
    file("areas/finance.md", ["finance"], [
      "- [stated] Monthly net burn is about £120,000. <!-- by:t at:2026-10-01 -->",
      "- [stated] Invoices are paid through Ledgerly. <!-- by:t at:2026-06-01 -->",
    ]),
    file("areas/hiring.md", ["hiring"], ["- [stated] There are 4 open roles. <!-- by:t at:2026-10-01 -->"]),
  ],
};

function errorOf(fn: () => unknown): MemoryError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(MemoryError);
    return e as MemoryError;
  }
  throw new Error("expected a MemoryError");
}

describe("note dates in any common written form", () => {
  it.each([
    ["a bold date followed by attendees", "**3 Dec 2026**, Priya Natarajan and Tom Reyes", "2026-12-03"],
    ["a weekday, a date and a time", "Wednesday 2 December 2026 at 09:30 with Hana", "2026-12-02"],
    ["day first with slashes", "02/12/2026 · Ops", "2026-12-02"],
    ["month first with a comma", "Dec 2, 2026 - board prep", "2026-12-02"],
    ["day first with dots", "2.12.2026, Ruth Adebayo", "2026-12-02"],
    ["year first with slashes", "2026/12/02", "2026-12-02"],
    ["an ordinal with 'of'", "Thursday the 3rd of December, 2026", "2026-12-03"],
    ["a Sent field", "Sent: Thursday, December 3, 2026 4:12 PM", "2026-12-03"],
    ["a Released field", "Released: 3 December 2026", "2026-12-03"],
  ])("reads %s", (_name, line, date) => {
    expect(parse(`# Ops review\n\n${line}\n\n- The courier contract renews on 1 March 2027\n`).date).toBe(date);
  });

  it("reads attendees written after the date, and keeps a non-name tail out of them", () => {
    const named = parse("# Supplier review\n\n**3 Dec 2026**, Priya Natarajan and Tom Reyes\n\n- The courier contract renews on 1 March 2027\n");
    expect(named.attendees).toEqual(["Priya Natarajan", "Tom Reyes"]);
    expect(named.sections.flatMap((s) => s.items)).toEqual(["The courier contract renews on 1 March 2027"]);
    const described = parse("# Supplier review\n\n3 Dec 2026, notes from the courier catch-up\n\n- The courier contract renews on 1 March 2027\n");
    expect(described.attendees).toEqual([]);
    expect(described.sections.flatMap((s) => s.items)).toEqual(["The courier contract renews on 1 March 2027"]);
  });

  it("finds the date at the top of the first section, then in the title, then in the file name", () => {
    expect(parse("# Ops\n## Notes\n2 Dec 2026, Alex and Sam\n- Refunds now take 3 days\n").date).toBe("2026-12-02");
    expect(parse("# Ops\n## Notes\n2 Dec 2026, Alex and Sam\n- Refunds now take 3 days\n").sections[0]!.items).toEqual(["Refunds now take 3 days"]);
    expect(parse("# Ops review, 4 Dec 2026\n- Refunds now take 3 days\n").date).toBe("2026-12-04");
    expect(parse("# Ops review\n- Refunds now take 3 days\n", "ops-2026-12-05.md").date).toBe("2026-12-05");
  });

  it("looks past header fields for the date line, but not deep into the content", () => {
    expect(parse("# Ops\nAttendees: Alex, Sam\nLocation: Zoom\nAgenda: refunds\n27 Nov 2026, notes from the ops call\n- Refunds now take 3 days\n").date).toBe("2026-11-27");
    const deep = "# Ops\nRefunds now take 3 days.\n\nThe courier renews soon.\n\nWe met the new agency.\n\n27 Nov 2026, notes\n";
    expect(errorOf(() => parse(deep, "ops.md")).message).toMatch(/no date/);
  });

  it("fails with a hint when there is no date anywhere", () => {
    const err = errorOf(() => parse("# Ops review\n- Refunds now take 3 days\n", "ops.md"));
    expect(err.code).toBe("INVALID_FORMAT");
    expect(err.message).toMatch(/no date/);
    expect(err.hint).toMatch(/file name/);
  });

  it("does not take a sentence that opens with a date for the note's date", () => {
    const doc = parse("# Plan\n\n1 March 2027 is when the courier contract renews\n\n- Refunds now take 3 days\n", "plan-2026-12-01.md");
    expect(doc.date).toBe("2026-12-01");
    expect(doc.sections[0]!.items).toContain("1 March 2027 is when the courier contract renews");
    expect(leadingDate("1 March 2027 is when the courier contract renews")).toBeNull();
  });

  it("does not read a version number as a dotted date, and needs a year to guess from a header", () => {
    expect(matchDate("version 2.3.1 is out")).toBeNull();
    expect(headerDate("3 Dec, Alex and Sam", "notes.md")).toBeNull();
    expect(headerDate("3 Dec, Alex and Sam", "notes-2026.md")).toEqual({ date: "2026-12-03", rest: "Alex and Sam" });
  });

  it("reads a dated note typed without any markdown", () => {
    const text = "4 Dec 2026, Alex Example and Ruth Adebayo\n\nThere are now 5 open roles after the design hire.\nThe office move is set for 8 January 2027.\n";
    expect(detectFormat(text, "x.txt")).toBe("granola-markdown");
    const doc = parse(text, "x.txt");
    expect(doc.date).toBe("2026-12-04");
    expect(doc.attendees).toEqual(["Alex Example", "Ruth Adebayo"]);
  });
});

describe("saved emails", () => {
  const EMAIL = [
    "From: Rowan Pike <rowan@bedline.example>",
    "To: Alex Example <alex@snoozly.example>",
    "Cc: \"Okafor, Sam\" <sam@snoozly.example>",
    "Date: Fri, 4 Dec 2026 10:02:11 +0000",
    "Subject: Re: Fwd: Bedline trial numbers",
    "",
    "Hi Alex,",
    "",
    "The Bedline trial is now live in 42 showrooms.",
    "Card activation is running at 12 percent.",
    "",
    "Thanks,",
    "Rowan",
    "Head of retail, Bedline",
    "",
    "On Thu, 3 Dec 2026 at 09:00, Alex Example <alex@snoozly.example> wrote:",
    "> The Bedline trial runs in 30 showrooms.",
  ].join("\n");

  it("reads the headers: title from the subject, date, sender and everyone addressed", () => {
    const doc = parse(EMAIL, "mail.eml");
    expect(doc.format).toBe("granola-markdown");
    expect(doc.title).toBe("Bedline trial numbers");
    expect(doc.date).toBe("2026-12-04");
    expect(doc.author).toBe("Rowan Pike <rowan@bedline.example>");
    expect(doc.attendees).toEqual(["Rowan Pike <rowan@bedline.example>", "Alex Example <alex@snoozly.example>", "Okafor, Sam <sam@snoozly.example>"]);
  });

  it("keeps the message and drops the greeting, the sign-off with the signature under it, and the quoted reply", () => {
    const items = parse(EMAIL, "mail.eml").sections.flatMap((s) => s.items);
    expect(items).toEqual(["The Bedline trial is now live in 42 showrooms.", "Card activation is running at 12 percent."]);
  });

  it("gives what the other party writes the observed tag, and what the owner writes the stated tag", async () => {
    const theirs = await ingestNote({ text: EMAIL, fileName: "mail.eml" }, SNAPSHOT, { now: NOW });
    expect(theirs.matches.map((m) => m.candidate.provenance)).toEqual(["observed", "observed"]);
    const mine = [
      "From: Alex Example <alex@snoozly.example>",
      "To: Rowan Pike <rowan@bedline.example>",
      "Date: 4 Dec 2026",
      "Subject: Card fee",
      "",
      "Our card fee rises to £3.50 per activated card from 1 January 2027.",
      "Support now opens at 08:00 on weekdays.",
    ].join("\n");
    const cs = await ingestNote({ text: mine, fileName: "mail.eml" }, SNAPSHOT, { now: NOW });
    expect(cs.matches.map((m) => m.candidate.provenance)).toEqual(["stated", "stated"]);
  });

  it("keeps a forwarded message's body and drops its header block, and is never fooled by a single Date line", () => {
    const fwd = "Subject: Fwd: rota\nFrom: Sam Okafor <sam@snoozly.example>\nDate: 4 Dec 2026\n\n---------- Forwarded message ---------\nFrom: Ruth Adebayo <ruth@snoozly.example>\nDate: 3 Dec 2026\nSubject: rota\n\nThe weekend rota now starts on 9 January 2027.\n";
    expect(readEmailHeader(fwd)!.body.filter((l) => l.trim() !== "")).toEqual(["The weekend rota now starts on 9 January 2027."]);
    expect(readEmailHeader("# Weekly\nDate: 4 Dec 2026\n- Refunds take 3 days\n")).toBeNull();
  });

  it("does not cut at a sentence that starts with thanks", () => {
    const text = "From: Rowan Pike <rowan@bedline.example>\nSubject: numbers\nDate: 4 Dec 2026\n\nThanks for the call.\nThe Bedline trial is now live in 42 showrooms.\n";
    expect(parse(text, "m.eml").sections.flatMap((s) => s.items)).toEqual(["Thanks for the call.", "The Bedline trial is now live in 42 showrooms."]);
  });
});

describe("transcripts and owners", () => {
  it("takes the owner from an attendee marked (Me), and strips bracketed notes from names", () => {
    expect(readAttendees("Alex Example (Me), Rowan Pike (Bedline)")).toEqual({ names: ["Alex Example", "Rowan Pike"], owner: "Alex Example" });
    const doc = parse("Bedline call, 4 Dec 2026\nAttendees: Hana Sato (me), Rowan Pike (Bedline)\n\nHana: We start on Monday.\nRowan: The trial is live in 42 showrooms.\n", "call.txt");
    expect(doc.owner).toBe("Hana Sato");
    expect(doc.transcript.map((t) => t.side)).toEqual(["me", "them"]);
  });

  it("reads memory's owner from profile.md aliases", () => {
    expect(memoryOwner(SNAPSHOT)).toBe("Alex Example");
    expect(memoryOwner({ head: "x", files: [] })).toBeUndefined();
  });

  it("decides first-name speakers against memory's owner when the transcript names no owner", async () => {
    const text = "Bedline call\n04/12/2026\n\nAlex: Our card fee goes to £3.50 per activated card from 1 January 2027.\nRowan: The Bedline trial is now live in 42 showrooms.\n";
    expect(parse(text, "call.txt").transcript.map((t) => t.side)).toEqual(["unknown", "unknown"]);
    const cs = await ingestNote({ text, fileName: "call.txt" }, SNAPSHOT, { now: NOW });
    const byText = new Map(cs.matches.map((m) => [m.candidate.text, m.candidate.provenance]));
    expect(byText.get("Our card fee goes to £3.50 per activated card from 1 January 2027")).toBe("stated");
    expect(byText.get("The Bedline trial is now live in 42 showrooms")).toBe("observed");
  });

  it("detects a release note from a title announcing a product version, and names the release without its tagline", async () => {
    const text = "# Snoozly 3.1 is out: calmer mornings\n\n4 December 2026\n\nThe wake-up alarm now fades in over 60 seconds. Sleep sounds load twice as fast on older phones. We hope you enjoy it.\n";
    expect(detectFormat(text, "x.md")).toBe("release-note");
    expect(detectFormat("# Planning the 3.1 release\n- Scope is fixed\n", "x.md")).toBe("granola-markdown");
    const { candidates } = await new DeterministicExtractor().extract(parse(text));
    expect(candidates[0]).toMatchObject({ text: "Snoozly 3.1: The wake-up alarm now fades in over 60 seconds", topic: "Snoozly 3.1", basis: "prose" });
    expect(candidates.map((c) => c.text)).not.toContain("Snoozly 3.1: We hope you enjoy it");
  });
});

describe("second-hand reports", () => {
  it.each([
    "I heard Quillby is cutting its price to £6.99",
    "Her contact at head office told her the trial is in 50 showrooms",
    "Someone on their team told me the trial is in 50 showrooms",
    "Apparently the trial is in 50 showrooms",
    "Word is that Quillby has 2 million users",
    "A friend at the agency says the budget is £40,000",
  ])("reads %s as hearsay", (text) => {
    expect(isHearsay(text)).toBe(true);
  });

  it.each(["Fiona told Sam that Wellway now wants conversion above 8 percent", "We heard back from the lawyers with the signed contract", "The contact for Bedline is Rowan Pike"])(
    "does not read %s as hearsay",
    (text) => {
      expect(isHearsay(text)).toBe(false);
    },
  );

  const call = (items: string[]): NoteDoc => ({
    format: "granola-api",
    sourceId: "granola/not-test",
    title: "Snoozly x Bedline",
    date: "2026-12-04",
    owner: "Alex Example",
    attendees: ["Rowan Pike"],
    people: ["Alex Example <alex@snoozly.example>", "Rowan Pike <rowan@bedline.example>"],
    sections: [{ heading: "Recap", items }],
    privateNotes: [],
    transcript: [],
  });

  it("marks hearsay and the other party's talk about a third company as second hand and observed", async () => {
    const { candidates } = await new DeterministicExtractor().extract(
      call([
        "Alex heard that Quillby now charges £6.99 per month",
        "Rowan said Quillby charges £6.99 per month for its Plus plan",
        "Rowan said Bedline now has 42 showrooms",
        "Alex confirmed the card fee is £3.50 per activated card",
      ]),
    );
    expect(candidates.map((c) => [c.provenance, Boolean(c.secondHand)])).toEqual([
      ["observed", true],
      ["observed", true],
      ["observed", false],
      ["stated", false],
    ]);
  });

  it("never lets a second-hand fact replace a memory line", async () => {
    const c: Candidate = {
      text: "Rowan said Quillby charges £6.99 per month for its Plus plan",
      provenance: "observed",
      source: "granola/not-test",
      asOf: "2026-12-04",
      origin: { part: "section", label: "Recap", quote: "x" },
      secondHand: true,
    };
    const [hearsay] = await matchCandidates([c], SNAPSHOT, { now: NOW });
    expect(hearsay!.class).toBe("contradiction");
    expect(hearsay!.reason).toMatch(/second hand/);
    const [direct] = await matchCandidates([{ ...c, secondHand: undefined } as Candidate], SNAPSHOT, { now: NOW });
    expect(direct!.class).toBe("update");
  });
});

describe("what is not a fact to store", () => {
  it.each([
    ["a race at the weekend", "I've got my 10k on Saturday so I'm a bit tired"],
    ["a holiday", "I'm on holiday from the 3rd until the 12th"],
    ["an apology", "Rowan apologised that the slides were late"],
    ["a relay team", "Their relay team won on Sunday"],
  ])("skips %s as small talk", (_name, text) => {
    expect(isSmallTalk(text)).toBe(true);
  });

  it.each([
    ["a small-talk word inside a company name", "Rain & Kettle Studios has 12 sites across the north"],
    ["a fact beside a small-talk clause", "Because the weather knocks the signal out, the sleep sounds now work offline"],
    ["an amount beside a small-talk word", "Coffee for the offsite costs £240"],
  ])("keeps %s", (_name, text) => {
    expect(isSmallTalk(text)).toBe(false);
  });

  it.each(["The launch was originally planned for 3 March", "Option C, a 30 day window, was rejected", "Option D: rejected, too costly", "Support used to be open on Saturdays"])(
    "skips a past or rejected option: %s",
    (text) => {
      expect(isNotCurrent(text)).toBe(true);
    },
  );

  it("does not skip a current fact that merely mentions what changed", () => {
    expect(isNotCurrent("The launch moved to 9 March 2027")).toBe(false);
    expect(isNotCurrent("Quillby rejected the partnership offer")).toBe(false);
  });

  it("reads the answer after a reported question as its own statement", async () => {
    const doc: NoteDoc = {
      format: "granola-markdown",
      sourceId: "note/q",
      title: "Q",
      date: "2026-12-04",
      attendees: [],
      sections: [{ heading: "Recap", items: ["Rowan asked whether staff can use it; Alex said no, it is only for customers over 18"] }],
      privateNotes: [],
      transcript: [],
    };
    const { candidates, skipped } = await new DeterministicExtractor().extract(doc);
    expect(candidates.map((c) => c.text)).toEqual(["Alex said no, it is only for customers over 18"]);
    expect(skipped).toEqual([{ kind: "question", text: "Rowan asked whether staff can use it" }]);
  });
});

describe("how a fact is presented decides what ingest may write by itself", () => {
  const note = (over: Partial<NoteDoc>): NoteDoc => ({
    format: "decision-note",
    sourceId: "note/d",
    title: "Decision",
    date: "2026-12-04",
    attendees: [],
    sections: [],
    privateNotes: [],
    transcript: [],
    ...over,
  });

  it("tags decisions as records, a decision note's context as background, long paragraphs as prose and talk as conversation", async () => {
    const { candidates } = await new DeterministicExtractor().extract(
      note({
        sections: [
          { heading: "Context", items: ["The Bedline trial has 30 showrooms"] },
          { heading: "Decision", items: ["The card fee rises to £3.50 per activated card from 1 January 2027", "The trial adds 12 showrooms in Wales. The Welsh showrooms open on 4 January 2027. Each one gets 400 cards."] },
        ],
        transcript: [{ side: "them", speaker: "Rowan", text: "The trial now has 42 showrooms." }],
      }),
    );
    expect(candidates.map((c) => c.basis)).toEqual(["background", "record", "prose", "prose", "prose", "conversation"]);
  });

  const SNAP = SNAPSHOT;
  const match = (c: Partial<Candidate>, m: Partial<Match>): Match => ({
    candidate: { text: "x", provenance: "stated", source: "note/d", asOf: "2026-12-04", origin: { part: "section", label: "Decision", quote: "x" }, ...c },
    class: "new",
    reason: "Nothing in memory says this.",
    confidence: 0.8,
    targetPath: "areas/hiring.md",
    targetBy: "name",
    ...m,
  });
  const plan = (m: Match) => planChanges([m], SNAP, { now: NOW, actor: "ingest" });

  it("never edits background, even an update", () => {
    const upd = match({ text: "There are now 6 open roles", basis: "background" }, { class: "update", memory: { path: "areas/hiring.md", line: 7, lineId: "x", text: "There are 4 open roles." } });
    const out = plan(upd);
    expect(out.edits).toEqual([]);
    expect(out.needsReview[0]!.reason).toMatch(/background/);
  });

  it("never appends a second-hand fact", () => {
    const out = plan(match({ text: "There are 6 open roles at Quillby", secondHand: true }, {}));
    expect(out.edits).toEqual([]);
    expect(out.needsReview[0]!.reason).toMatch(/second hand/);
  });

  it("never appends to a file chosen only by a common word", () => {
    const out = plan(match({ text: "Wren leads hiring at Late Lamp from 4 January 2027" }, { targetBy: "word" }));
    expect(out.edits).toEqual([]);
    expect(out.needsReview[0]!.reason).toMatch(/common word/);
  });

  it("appends talk and prose only with a lasting value", () => {
    const talk = (text: string, basis: Candidate["basis"]) => plan(match({ text, basis, origin: { part: "transcript", label: "Rowan", quote: text } }, {}));
    expect(talk("We hired a recruiter for the design roles", "conversation").edits).toEqual([]);
    expect(talk("We hired a recruiter for the design roles", "conversation").needsReview[0]!.reason).toMatch(/conversation/);
    expect(talk("The recruiter fee is 15 percent of the first salary", "conversation").edits).toHaveLength(1);
    expect(talk("The careers page was rewritten and moved", "prose").needsReview[0]!.reason).toMatch(/running text/);
    expect(plan(match({ text: "The careers page was moved to the new site", basis: "record" }, {})).edits).toHaveLength(1);
  });

  it("never supersedes a line that the note only negates", async () => {
    const c: Candidate = {
      text: "Invoices are not all paid through Ledgerly yet",
      provenance: "stated",
      source: "note/d",
      asOf: "2026-12-04",
      origin: { part: "section", label: "Finance", quote: "x" },
    };
    const [m] = await matchCandidates([c], SNAPSHOT, { now: NOW });
    expect(m!.class).not.toBe("update");
  });
});
