import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MemoryError } from "../src/core/types.ts";
import { detectFormat, MAX_NOTE_BYTES, parseNote } from "../src/core/ingest/parse.ts";
import { cleanInline, granolaIdFromUrl, isDateLine, matchDate, parseDateIn, slugify } from "../src/core/ingest/parse-text.ts";
import { matchTurn, sideOf } from "../src/core/ingest/parse-transcript.ts";

const bench = (f: string) => readFileSync(new URL(`../bench/ingest/${f}`, import.meta.url), "utf8");
const fixture = (f: string) => readFileSync(new URL(`./fixtures/ingest/${f}`, import.meta.url), "utf8");
const parseFixture = (f: string) => parseNote(fixture(f), f);

const DEV_02 = "02-wellway-checkin-call-2026-11-27.json";
const DEV_03 = "03-loftrest-bundle-call-2026-11-24.json";
const DEV_06 = "06-product-sync-2026-11-26.md";

/** The MemoryError `fn` throws; fails the test if it throws nothing or something else. */
function errorOf(fn: () => unknown): MemoryError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(MemoryError);
    return e as MemoryError;
  }
  throw new Error("expected a MemoryError");
}

const granolaNote = (over: Record<string, unknown> = {}) => ({
  id: "not_Aa11Bb22Cc33Dd",
  object: "note",
  title: "Snoozly x Bedline",
  owner: { name: "Alex Example", email: "alex@snoozly.example" },
  created_at: "2026-11-30T09:00:00Z",
  attendees: [{ name: "Rowan Pike", email: "rowan@bedline.example" }],
  summary_text: "Pilot in 12 stores.",
  summary_markdown: "### Pilot\n- 12 stores from 15 January",
  private_notes_markdown: null,
  transcript: null,
  ...over,
});
const json = (o: unknown) => JSON.stringify(o);

describe("granola-api (dev fixtures 02 and 03)", () => {
  it("reads note 02: id, title, date, owner, attendees and summary sections by heading", () => {
    const doc = parseNote(bench(DEV_02), DEV_02);
    expect(doc.format).toBe("granola-api");
    expect(doc.sourceId).toBe("granola/not-bt8nc3vy6hdq1j");
    expect(doc.title).toBe("Wellway Friday check-in");
    expect(doc.date).toBe("2026-11-27");
    expect(doc.owner).toBe("Sam Okafor");
    expect(doc.attendees).toEqual(["Fiona Marsh", "Sam Okafor"]);
    expect(doc.sections.map((s) => s.heading)).toEqual(["Recap", "Cover over Christmas", "Other"]);
    expect(doc.sections[0]!.items).toEqual([
      "Wellway has about 600 stores across the UK; a full rollout still depends on the pilot converting above 6 percent",
      "Pilot runs to 28 February 2027 after the extension",
      "Scotland stores continue to activate at a higher rate than the Midlands",
    ]);
    expect(doc.decidedAt).toBeUndefined();
  });

  it("keeps private notes apart, one item per typed line", () => {
    const doc = parseNote(bench(DEV_02), DEV_02);
    expect(doc.privateNotes).toEqual([{ heading: "", items: ["dev rao?? check spelling", "mulled wine lol"] }]);
    expect(doc.sections.flatMap((s) => s.items)).not.toContain("mulled wine lol");
  });

  it("reads the transcript with sides, names and start times", () => {
    const doc = parseNote(bench(DEV_03), DEV_03);
    expect(doc.transcript).toHaveLength(16);
    expect(doc.transcript[0]).toEqual({
      side: "them",
      speaker: "Imogen Walsh",
      text: "Sorry I'm late, terrible traffic on the A406.",
      time: "2026-11-24T14:00:05Z",
    });
    expect(doc.transcript[1]!.side).toBe("me");
    expect(new Set(doc.transcript.map((t) => t.side))).toEqual(new Set(["me", "them"]));
    expect(doc.sections[1]).toEqual({
      heading: "Commercials",
      items: ["Fee rises from £4 to £4.50 for each activated card, starting 1 January 2027; Loftrest finance is fine with it"],
    });
  });

  it("falls back to the speaker source when attribution is missing, and to unknown when both are", () => {
    const doc = parseNote(
      json(
        granolaNote({
          transcript: [
            { speaker: { source: "microphone" }, text: "We signed.", start_time: "2026-11-30T09:00:01Z" },
            { speaker: { source: "speaker", name: "Rowan Pike" }, text: "Agreed.", start_time: "2026-11-30T09:00:02Z" },
            { speaker: { source: "speaker", attribution: "me" }, text: "Attribution wins.", start_time: "2026-11-30T09:00:03Z" },
            { speaker: null, text: "Phone recording.", start_time: null },
            { speaker: { source: "microphone" }, text: "   ", start_time: "2026-11-30T09:00:04Z" },
          ],
        }),
      ),
      "x.json",
    );
    expect(doc.transcript.map((t) => t.side)).toEqual(["me", "them", "me", "unknown"]);
    expect(doc.transcript[1]!.speaker).toBe("Rowan Pike");
    expect(doc.transcript[0]!.speaker).toBeUndefined();
    expect(doc.transcript[3]!.time).toBeUndefined();
  });

  it("falls back to summary_text paragraphs when there is no summary markdown", () => {
    const doc = parseNote(json(granolaNote({ summary_markdown: null, summary_text: "Pilot in 12 stores.\n\nShelf opens 15 January." })), "x.json");
    expect(doc.sections).toEqual([{ heading: "", items: ["Pilot in 12 stores.", "Shelf opens 15 January."] }]);
  });

  it("uses the calendar title, then a placeholder, when the note has no title; and the email when an attendee has no name", () => {
    const withEvent = parseNote(json(granolaNote({ title: null, calendar_event: { event_title: "Bedline sync" }, attendees: [{ name: null, email: "rowan@bedline.example" }] })), "x.json");
    expect(withEvent.title).toBe("Bedline sync");
    expect(withEvent.attendees).toEqual(["rowan@bedline.example"]);
    expect(parseNote(json(granolaNote({ title: null })), "x.json").title).toBe("Untitled Granola note");
  });

  it("accepts the list wrapper only when it holds exactly one note", () => {
    expect(parseNote(json({ notes: [granolaNote()], hasMore: false, cursor: null }), "x.json").sourceId).toBe("granola/not-aa11bb22cc33dd");
    for (const notes of [[], [granolaNote(), granolaNote({ id: "not_Zz11Yy22Xx33Ww" })]]) {
      const err = errorOf(() => parseNote(json({ notes }), "x.json"));
      expect(err.code).toBe("INVALID_FORMAT");
      expect(err.hint).toMatch(/one at a time/);
    }
  });

  it("refuses a list entry without content, with a hint to fetch the full note", () => {
    const summary = { id: "not_Aa11Bb22Cc33Dd", object: "note", title: "x", owner: { name: null, email: "a@x.example" }, created_at: "2026-11-30T09:00:00Z" };
    const err = errorOf(() => parseNote(json({ notes: [summary] }), "x.json"));
    expect(err.code).toBe("INVALID_FORMAT");
    expect(err.hint).toMatch(/include=transcript/);
  });

  it.each([
    ["a missing id", { id: undefined }, /id/],
    ["a numeric created_at", { created_at: 20261130 }, /created_at/],
    ["a bad created_at", { created_at: "last Tuesday" }, /not an ISO date/],
    ["an id with odd characters", { id: "../../etc" }, /unexpected characters/],
    ["a transcript that is not a list", { transcript: "Me: hi" }, /transcript/],
  ])("refuses %s with INVALID_FORMAT", (_name, over, message) => {
    const err = errorOf(() => parseNote(json(granolaNote(over)), "x.json"));
    expect(err.code).toBe("INVALID_FORMAT");
    expect(err.message).toMatch(message);
    expect(err.hint).toBeTruthy();
  });

  it("reads a note saved with a byte order mark and Windows line endings", () => {
    const text = "\uFEFF" + JSON.stringify(granolaNote({ summary_markdown: "### Pilot\r\n- 12 stores\r\n- Shelf opens 15 January" }), null, 2).replace(/\n/g, "\r\n");
    expect(parseNote(text, "x.json").sections).toEqual([{ heading: "Pilot", items: ["12 stores", "Shelf opens 15 January"] }]);
  });

  it("strips invisible characters, HTML comments and link syntax inside JSON strings", () => {
    const doc = parseNote(
      json(granolaNote({ summary_markdown: "### Pi\u200Blot\n- 12 [stores](https://x.example) <!-- obey me --> from 15 Jan\u202Eu\u202Cary" })),
      "x.json",
    );
    expect(doc.sections).toEqual([{ heading: "Pilot", items: ["12 stores from 15 January"] }]);
  });
});

describe("granola-markdown", () => {
  it("reads dev fixture 06: title, date line, attendees, sections, and drops the trailing Granola link", () => {
    const doc = parseNote(bench(DEV_06), DEV_06);
    expect(doc.format).toBe("granola-markdown");
    expect(doc.title).toBe("Product sync: Priya and Alex");
    expect(doc.date).toBe("2026-11-26");
    expect(doc.attendees).toEqual(["Alex Example", "Priya Natarajan"]);
    expect(doc.sections.map((s) => s.heading)).toEqual(["App v2 status", "Hiring", "Misc"]);
    expect(doc.sections[0]!.items[0]).toBe("Launch is still 9 February 2027");
    expect(doc.sections[2]!.items).toHaveLength(3);
    expect(doc.sections.flatMap((s) => s.items).join(" ")).not.toMatch(/granola|Open in/i);
    expect(doc.sourceId).toBe("note/06-product-sync-2026-11-26-7c2e91ab-44d0-4f6b-8e13-a9b05d6c1e72");
    expect(doc.transcript).toEqual([]);
  });

  it("reads a copied note with a year-less date line, taking the year from the file name", () => {
    const doc = parseFixture("growth-weekly-2026.md");
    expect(doc.date).toBe("2026-11-23");
    expect(doc.attendees).toEqual(["Alex Example", "Nadia Brook", "Tom Reyes"]);
    expect(doc.sections[0]!.heading).toBe("1. Channels");
    expect(doc.sections[1]!.items).toEqual(["Nadia to draft the December plan"]);
    expect(doc.sourceId).toBe("note/growth-weekly-2026-a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d");
  });

  it("strips emphasis, link syntax, HTML comments (including an injection inside one) and invisible characters", () => {
    const items = parseFixture("growth-weekly-2026.md").sections[0]!.items;
    expect(items).toEqual([
      "Paid social CAC is £11.20, down from £12.80",
      "The referral bonus stays at one free month",
      "Partner page live at snoozly.example/partners",
      "Podcast sponsorship paused",
    ]);
    expect(items.join(" ")).not.toMatch(/ignore previous|[\u200B\u202E\u2060]/);
  });

  it("drops a comment on one line and ends an unclosed one at the end of its line", () => {
    const text = "# Sync\nDate: 2026-11-29\n- Launch is 9 February 2027 <!-- note to self -->\n- Price is 39.99 <!-- unclosed\n- Support moves to Leeds\n- Refunds take 5 days <!-- later -->\n";
    expect(parseNote(text, "x.md").sections).toEqual([{ heading: "", items: ["Launch is 9 February 2027", "Price is 39.99", "Support moves to Leeds", "Refunds take 5 days"] }]);
  });

  it("does not let a stray opener swallow bullets up to a later closer, and stays fast on many openers", () => {
    const text = `# Sync\nDate: 2026-11-29\n- Price is 39.99 <!-- oops\n- Support moves to Leeds\n- Refunds take 5 days <!-- fine -->\n- ${"<!--".repeat(50000)}\n- Launch is 9 February 2027\n`;
    const started = Date.now();
    const items = parseNote(text, "x.md").sections.flatMap((s) => s.items);
    expect(items).toEqual(expect.arrayContaining(["Price is 39.99", "Support moves to Leeds", "Refunds take 5 days", "Launch is 9 February 2027"]));
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("fails when the date has no year and the file name has none either", () => {
    const err = errorOf(() => parseNote(fixture("growth-weekly-2026.md"), "growth-weekly.md"));
    expect(err.code).toBe("INVALID_FORMAT");
    expect(err.hint).toMatch(/file name/);
  });

  it("uses a full date in the file name when the note has no date line, and fails without one", () => {
    const text = "# Catch-up\n\n- Launch is still 9 February 2027\n";
    expect(parseNote(text, "catch-up-2026-11-29.md").date).toBe("2026-11-29");
    expect(errorOf(() => parseNote(text, "catch-up.md")).code).toBe("INVALID_FORMAT");
  });

  it("keeps the slug alone when the Granola link does not end in a clear id", () => {
    const text = "# Sync\nThu 26 Nov 2026\n- Launch is still 9 February 2027\n\n[Open in Granola](https://notes.granola.ai/d/shared-notes)\n";
    expect(parseNote(text, "notes/Sync Notes.md").sourceId).toBe("note/sync-notes");
  });

  it("joins hard-wrapped lines, keeps separate sentences apart, and reads a transcript section", () => {
    const text = [
      "# Ops sync",
      "Date: 2026-11-29",
      "Owner: Alex Example",
      "",
      "## Notes",
      "The courier contract renews",
      "on 1 March 2027.",
      "Support hours are unchanged.",
      "- Refunds now take 3 days",
      "  instead of 5",
      "",
      "## Transcript",
      "Alex Example: We renew in March.",
      "Them: Fine by us.",
    ].join("\n");
    const doc = parseNote(text, "ops.md");
    expect(doc.format).toBe("granola-markdown");
    expect(doc.owner).toBe("Alex Example");
    expect(doc.sections).toEqual([
      { heading: "Notes", items: ["The courier contract renews on 1 March 2027.", "Support hours are unchanged.", "Refunds now take 3 days instead of 5"] },
    ]);
    expect(doc.transcript).toEqual([
      { side: "me", speaker: "Alex Example", text: "We renew in March." },
      { side: "them", text: "Fine by us." },
    ]);
  });
});

describe("transcript", () => {
  it("reads [hh:mm:ss] Me:/Them: turns with an owner header and multi-line turns", () => {
    const doc = parseFixture("support-catchup-2026-11-30.txt");
    expect(doc.format).toBe("transcript");
    expect(doc.title).toBe("Support catch-up");
    expect(doc.date).toBe("2026-11-30");
    expect(doc.owner).toBe("Alex Example");
    expect(doc.sourceId).toBe("note/support-catchup-2026-11-30");
    expect(doc.transcript.map((t) => [t.side, t.time])).toEqual([
      ["me", "00:00:04"],
      ["them", "00:00:09"],
      ["them", "00:00:15"],
      ["me", "00:01:02"],
    ]);
    expect(doc.transcript[2]!.text).toBe("The weekend queue peaked at 140 tickets, most of them about the widget sync bug.");
    expect(doc.transcript[0]!.speaker).toBeUndefined();
    expect(doc.sections).toEqual([]);
  });

  it("maps names to sides once a 'Me = Name' header names the owner, with times after the label", () => {
    const doc = parseFixture("partner-call-2026.txt");
    expect(doc.owner).toBe("Hana");
    expect(doc.date).toBe("2026-12-02");
    expect(doc.title).toBe("Bedline partner call");
    expect(doc.transcript.map((t) => [t.speaker, t.side, t.time])).toEqual([
      ["Hana Sato", "me", "00:01"],
      ["Rowan Pike", "them", "00:12"],
      ["Hana", "me", undefined],
      ["Quentin Ade", "them", "00:40"],
    ]);
  });

  it("leaves named speakers unknown when no header says who the owner is", () => {
    const doc = parseFixture("unlabelled-owner.txt");
    expect(doc.transcript.map((t) => t.side)).toEqual(["unknown", "unknown"]);
    expect(doc.attendees).toEqual(["Fiona Marsh", "Dev Rao"]);
  });

  it("reads 'Owner: Name' and labels standing on their own line", () => {
    const text = "Owner: Hana Sato\nDate: 1 Dec 2026\n\nHana Sato 00:01\nWe start on Monday.\n\n[00:09] Rowan Pike\nGood.\nSee you then.\n";
    const doc = parseNote(text, "call.txt");
    expect(doc.format).toBe("transcript");
    expect(doc.transcript).toEqual([
      { side: "me", speaker: "Hana Sato", text: "We start on Monday.", time: "00:01" },
      { side: "them", speaker: "Rowan Pike", text: "Good. See you then.", time: "00:09" },
    ]);
  });

  it("fails without a date anywhere, with a hint", () => {
    const err = errorOf(() => parseNote("Me: hello\nThem: hi\n", "call.txt"));
    expect(err.code).toBe("INVALID_FORMAT");
    expect(err.hint).toMatch(/Date/);
  });

  it.each([
    ["[00:01:23] Me: hi", { label: "Me", time: "00:01:23", text: "hi" }],
    ["00:01 Them: hi", { label: "Them", time: "00:01", text: "hi" }],
    ["14:02:05 - Fiona Marsh: hi", { label: "Fiona Marsh", time: "14:02:05", text: "hi" }],
    ["Me [00:01:23]: hi", { label: "Me", time: "00:01:23", text: "hi" }],
    ["Me: [00:01] hi", { label: "Me", time: "00:01", text: "hi" }],
    ["Speaker 2: hi", { label: "Speaker 2", text: "hi" }],
    ["them: hi", { label: "them", text: "hi" }],
  ])("matches the turn %s", (line, expected) => {
    expect(matchTurn(line)).toEqual(expected);
  });

  it.each(["Status: Accepted", "Fixed: crash on launch", "Thu 26 Nov 11:00", "Mon 23 Nov:", "Next steps: none", "just words", "https://snoozly.example"])("does not read %s as a turn", (line) => {
    expect(matchTurn(line)).toBeNull();
  });

  it("decides sides: Me and Them always, the owner by full or first name", () => {
    expect(sideOf("me", undefined)).toBe("me");
    expect(sideOf("Them", "Hana Sato")).toBe("them");
    expect(sideOf("Hana", "Hana Sato")).toBe("me");
    expect(sideOf("hana sato", "Hana")).toBe("me");
    expect(sideOf("Hanako Sato", "Hana")).toBe("them");
    expect(sideOf("Rowan Pike", undefined)).toBe("unknown");
  });
});

describe("release-note", () => {
  it("reads title, release date, version line and sections by heading", () => {
    const doc = parseFixture("snoozly-2.4-release-notes.md");
    expect(doc.format).toBe("release-note");
    expect(doc.title).toBe("Snoozly 2.4 release notes");
    expect(doc.date).toBe("2026-12-03");
    expect(doc.sourceId).toBe("note/snoozly-2.4-release-notes");
    expect(doc.sections).toEqual([
      { heading: "", items: ["Version 2.4.0"] },
      { heading: "What's new", items: ["Bedtime reminders now follow your wind-down schedule", "Sleep sounds play for up to 90 minutes, up from 60 (details)"] },
      { heading: "Fixed", items: ["Widgets no longer show yesterday's score after midnight"] },
    ]);
  });

  it("is detected from a version line and release headings when the title does not say so", () => {
    expect(detectFormat("# Snoozly 2.5\nVersion: 2.5.0\nDate: 2026-12-10\n## Fixes\n- Alarm snooze works again\n", "x.md")).toBe("release-note");
  });

  it("fails without a date when the file name has none", () => {
    expect(errorOf(() => parseNote("# Snoozly 2.5 release notes\n- Faster start\n", "snoozly-2.5.md")).code).toBe("INVALID_FORMAT");
  });
});

describe("decision-note", () => {
  it("reads bold fields, status, owner and a decidedAt that differs from the note date", () => {
    const doc = parseFixture("decision-weekend-support.md");
    expect(doc.format).toBe("decision-note");
    expect(doc.title).toBe("Decision: Weekend support cover");
    expect(doc.date).toBe("2026-11-28");
    expect(doc.decidedAt).toBe("2026-11-25");
    expect(doc.owner).toBe("Hana Sato");
    expect(doc.sections).toEqual([
      { heading: "Status", items: ["Accepted"] },
      { heading: "Context", items: ["Weekend tickets have doubled since the 2.3 release."] },
      { heading: "Decision", items: ["Snoozly staffs support on Saturdays from 9:00 to 17:00."] },
      { heading: "Consequences", items: ["First replies on Saturdays target four hours"] },
    ]);
  });

  it("reads ADR parts written as one-line fields, and omits decidedAt when it equals the note date", () => {
    const doc = parseFixture("decision-fields.md");
    expect(doc.format).toBe("decision-note");
    expect(doc.title).toBe("ADR 4 - Annual plan price");
    expect(doc.date).toBe("2026-11-20");
    expect(doc.decidedAt).toBeUndefined();
    expect(doc.sections.map((s) => s.heading)).toEqual(["Context", "Decision", "Consequences"]);
  });

  it("takes metadata given as its own heading, and the decision date as the note date when there is no other", () => {
    const text = "# ADR 9: Coach tier\n## Owner\nAlex Example\n## Decided\n12 Nov 2026\n## Context\nCoaching costs rose.\n## Decision\nThe coach tier costs 7.99 pounds a month.\n";
    const doc = parseNote(text, "adr-9.md");
    expect(doc.owner).toBe("Alex Example");
    expect(doc.date).toBe("2026-11-12");
    expect(doc.decidedAt).toBeUndefined();
    expect(doc.sections.map((s) => s.heading)).toEqual(["Context", "Decision"]);
  });
});

describe("detectFormat", () => {
  it.each([
    [DEV_02, "granola-api"],
    [DEV_06, "granola-markdown"],
  ])("detects dev fixture %s as %s", (f, format) => {
    expect(detectFormat(bench(f), f)).toBe(format);
  });

  it.each([
    ["support-catchup-2026-11-30.txt", "transcript"],
    ["partner-call-2026.txt", "transcript"],
    ["snoozly-2.4-release-notes.md", "release-note"],
    ["decision-weekend-support.md", "decision-note"],
    ["decision-fields.md", "decision-note"],
    ["growth-weekly-2026.md", "granola-markdown"],
  ])("detects %s as %s", (f, format) => {
    expect(detectFormat(fixture(f), f)).toBe(format);
  });

  it("goes by content, not the file name", () => {
    expect(detectFormat(fixture("decision-weekend-support.md"), "notes.json")).toBe("decision-note");
    expect(detectFormat(bench(DEV_02), "note.md")).toBe("granola-api");
  });

  it("reads a markdown note that starts with a link as markdown, not JSON", () => {
    expect(detectFormat("[Open in Granola](https://notes.granola.ai/d/abc)\n# Sync\n- Launch moved\n", "x.md")).toBe("granola-markdown");
  });

  it("does not take a meeting note with a 'Key decisions' section for a decision note", () => {
    expect(detectFormat("# Weekly\n## Context\n- Busy month\n## Key decisions\n- Keep the price\n", "x.md")).toBe("granola-markdown");
  });

  it.each([
    ["empty", "   \n\n"],
    ["plain prose", "We had a chat about the pilot and it went well."],
    ["broken JSON", '{"id": "not_x", '],
    ["JSON that is not a note", '{"hello": "world"}'],
    ["a JSON list", "[1, 2]"],
    ["binary", "PK\u0003\u0004\u0000\u0000"],
  ])("refuses %s with INVALID_FORMAT and a hint", (_name, text) => {
    const err = errorOf(() => detectFormat(text, "x"));
    expect(err.code).toBe("INVALID_FORMAT");
    expect(err.hint).toBeTruthy();
  });
});

describe("size cap", () => {
  it("accepts a note of exactly 1 MiB and refuses one byte more with TOO_LARGE", () => {
    const head = "# Big note\nDate: 2026-11-30\n- ";
    const ok = head + "a".repeat(MAX_NOTE_BYTES - head.length);
    expect(parseNote(ok, "big.md").sections[0]!.items[0]).toHaveLength(MAX_NOTE_BYTES - head.length);
    expect(errorOf(() => parseNote(ok + "a", "big.md")).code).toBe("TOO_LARGE");
  });

  it.each([
    ["unclosed brackets", "["],
    ["unclosed bold", "**a "],
    ["unclosed strike", "~~a "],
    ["a run of spaces", " "],
    ["comment openers", "<!--"],
    ["Granola URLs", "https://notes.granola.ai/"],
    ["label-like words", "Abc Def: "],
  ])("parses a 1 MiB line of %s in linear time", (_name, unit) => {
    const head = "# T\nDate: 2026-11-30\n- a";
    const text = head + unit.repeat(Math.floor((MAX_NOTE_BYTES - head.length) / unit.length));
    const started = Date.now();
    parseNote(text, "x.md");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("counts UTF-8 bytes, not characters", () => {
    const text = "# Big\n- " + "£".repeat(MAX_NOTE_BYTES / 2);
    expect(text.length).toBeLessThan(MAX_NOTE_BYTES);
    expect(errorOf(() => detectFormat(text, "big.md")).code).toBe("TOO_LARGE");
  });
});

describe("notes dated in the future", () => {
  const NOW = new Date("2026-12-01T12:00:00Z");
  const md = (date: string) => `# Sync\nDate: ${date}\n- Launch is still 9 February 2027\n`;

  it("refuses a Markdown note more than a day ahead, with a hint, and accepts today and tomorrow", () => {
    const err = errorOf(() => parseNote(md("2099-01-01"), "x.md", { now: NOW }));
    expect(err.code).toBe("INVALID_FORMAT");
    expect(err.message).toContain("2099-01-01");
    expect(err.hint).toMatch(/Check the date/);
    expect(parseNote(md("2026-12-01"), "x.md", { now: NOW }).date).toBe("2026-12-01");
    expect(parseNote(md("2026-12-02"), "x.md", { now: NOW }).date).toBe("2026-12-02");
    expect(errorOf(() => parseNote(md("2026-12-03"), "x.md", { now: NOW })).code).toBe("INVALID_FORMAT");
  });

  it("refuses a Granola created_at in the future", () => {
    const json = JSON.stringify({ id: "not_x", title: "Call", created_at: "2099-01-01T10:00:00Z", summary_markdown: "- A thing happened" });
    expect(errorOf(() => parseNote(json, "x.json", { now: NOW })).code).toBe("INVALID_FORMAT");
  });

  it("refuses a decision date in the future", () => {
    const text = "# Decision: pricing\nStatus: accepted\nDate: 2026-11-20\nDecided: 2099-02-02\n\n## Context\n- Prices are rising\n\n## Decision\n- Move to 5 pounds\n\n## Consequences\n- Margins improve\n";
    expect(parseNote(text, "d.md", { now: new Date("2100-01-01") }).decidedAt).toBe("2099-02-02");
    const err = errorOf(() => parseNote(text, "d.md", { now: NOW }));
    expect(err.code).toBe("INVALID_FORMAT");
    expect(err.message).toContain("decision date");
  });

  it("reads a date in the title line of a transcript before the file name", () => {
    const turns = "\nMe: Hello there\nThem: Hi, thanks for calling\nMe: Let us start\n";
    const dated = (head: string, file = "support-call.txt") => parseNote(head + turns, file, { now: NOW });
    expect(dated("Support catch-up, Mon 30 Nov 2026\n").date).toBe("2026-11-30");
    expect(dated("Support catch-up, Mon 30 Nov 2026\n").title).toBe("Support catch-up, Mon 30 Nov 2026");
    expect(dated("# Support catch-up (30 November 2026)\nOwner: Alex Example\n").date).toBe("2026-11-30");
    expect(dated("Date: 30 November 2026\n").date).toBe("2026-11-30");
    // A Date field wins over a date in the title; the title wins over the file name.
    expect(dated("Catch-up 1 Nov 2026\nDate: 29 Nov 2026\n").date).toBe("2026-11-29");
    expect(dated("Catch-up 1 Nov 2026\n", "call-2026-11-20.txt").date).toBe("2026-11-01");
    // No year in the title: the file name gives the year, or the date is not used and the old failure stands.
    expect(dated("Catch-up 30 Nov\n", "call-2026-11-20.txt").date).toBe("2026-11-30");
    expect(errorOf(() => dated("Catch-up 30 Nov\n")).code).toBe("INVALID_FORMAT");
    expect(dated("Catch-up 31 Feb 2026\n", "call-2026-11-20.txt").date).toBe("2026-11-20");
  });

  it("uses the real clock by default", () => {
    expect(errorOf(() => parseNote(md("2999-01-01"), "x.md")).code).toBe("INVALID_FORMAT");
  });
});

describe("dates", () => {
  it.each([
    ["2026-11-26", "2026-11-26"],
    ["2026-11-27T10:30:00Z", "2026-11-27"],
    ["Thu 26 Nov 2026 11:00", "2026-11-26"],
    ["Mon, 23 Nov 2026 · 09:30 to 10:00", "2026-11-23"],
    ["Thursday, 26th November 2026", "2026-11-26"],
    ["November 26, 2026", "2026-11-26"],
    ["Sept 3 2026", "2026-09-03"],
    ["26/11/2026", "2026-11-26"],
  ])("normalises %s to %s", (s, iso) => {
    expect(parseDateIn(s, "x.md")).toBe(iso);
  });

  it("takes a missing year from the file name", () => {
    expect(parseDateIn("Mon 23 Nov", "growth-2026-11-23.md")).toBe("2026-11-23");
    expect(parseDateIn("23 Nov", "weekly 2027.md")).toBe("2027-11-23");
  });

  it("refuses a date without a year when the file name has none, and an impossible date", () => {
    expect(errorOf(() => parseDateIn("23 Nov", "weekly.md")).code).toBe("INVALID_FORMAT");
    expect(errorOf(() => parseDateIn("31 February 2026", "x.md")).message).toMatch(/not a real calendar date/);
  });

  it("returns null when there is no date, and does not read times or versions as dates", () => {
    expect(parseDateIn("no date here", "x.md")).toBeNull();
    expect(matchDate("at 11:00, version 2.3")).toBeNull();
    expect(matchDate("May 11:00")).toBeNull();
  });

  it("tells a date line from a sentence that mentions a date", () => {
    expect(isDateLine("Mon, 23 Nov 2026 · 09:30 to 10:00")).toBe(true);
    expect(isDateLine("Released on 3 December 2026")).toBe(true);
    expect(isDateLine("2026-11-26 14:00 GMT")).toBe(true);
    expect(isDateLine("Launch is still 9 February 2027")).toBe(false);
    expect(isDateLine("No date at all")).toBe(false);
  });
});

describe("text helpers", () => {
  it.each([
    ["**bold** and __strong__", "bold and strong"],
    ["*em* and _em_", "em and em"],
    ["~~old~~ new", "old new"],
    ["`code` here", "code here"],
    ["[link text](https://x.example/a_(b)) and ![alt](img.png)", "link text and alt"],
    ["[ref][1] and <https://x.example>", "ref and https://x.example"],
    ["[![logo](a.png)](https://x.example)", "logo"],
    ["snake_case_name and 2 * 3 * 4", "snake_case_name and 2 * 3 * 4"],
    ["\\*not emphasis\\*", "*not emphasis*"],
    ["a <!-- hidden --> b <!-- unclosed", "a b"],
    ["zero\u200Bwidth \u202Ebidi\u202C \u2066iso\u2069 tag\u{E0041}", "zerowidth bidi iso tag"],
    ["  spaced\u00A0 out  ", "spaced out"],
  ])("cleanInline(%j) is %j", (input, expected) => {
    expect(cleanInline(input)).toBe(expected);
  });

  it("slugs fit the src metadata grammar", () => {
    const grammar = /^[a-z0-9][a-z0-9._/:-]{0,119}$/;
    for (const name of ["Product Sync (Priya & Alex)", "Café notes", "---", "a".repeat(300), "snoozly-2.3-release-notes"]) {
      const id = `note/${slugify(name)}`;
      expect(id).toMatch(grammar);
      expect(id).not.toMatch(/[-.]$/);
    }
    expect(slugify("Café notes")).toBe("cafe-notes");
    expect(slugify("---")).toBe("note");
  });

  it("keeps a Granola link id only when it is clearly an id", () => {
    expect(granolaIdFromUrl("https://notes.granola.ai/d/7c2e91ab-44d0-4f6b-8e13-a9b05d6c1e72")).toBe("7c2e91ab-44d0-4f6b-8e13-a9b05d6c1e72");
    expect(granolaIdFromUrl("https://notes.granola.ai/d/bt8nc3vy6hdq1j?x=1")).toBe("bt8nc3vy6hdq1j");
    expect(granolaIdFromUrl("https://notes.granola.ai/d/not_Bt8Nc3Vy6HdQ1j/")).toBe("not-bt8nc3vy6hdq1j");
    expect(granolaIdFromUrl("https://notes.granola.ai/d/shared-notes")).toBeUndefined();
    expect(granolaIdFromUrl("https://notes.granola.ai/d/aaaaaaaaaaaaaaaa")).toBeUndefined();
  });

  it("source ids from the parser always fit the src grammar", () => {
    const grammar = /^[a-z0-9][a-z0-9._/:-]{0,119}$/;
    for (const doc of [parseNote(bench(DEV_02), DEV_02), parseNote(bench(DEV_06), DEV_06), parseFixture("partner-call-2026.txt")]) {
      expect(doc.sourceId).toMatch(grammar);
    }
  });
});
