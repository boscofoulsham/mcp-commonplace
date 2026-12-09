// Ingest matcher (DESIGN 7.11 step 3): duplicate, update, contradiction and new, with reasons,
// confidences and target files, on a small hand-made Snoozly memory.
import { describe, expect, it } from "vitest";
import { buildCorpus } from "../src/core/retrieval/index.ts";
import {
  DUPLICATE_DENSE,
  DUPLICATE_LEXICAL,
  INBOX_PATH,
  matchCandidates,
  shortDate,
  SUBJECT_SAME,
  SUBJECT_UNSURE,
} from "../src/core/ingest/match.ts";
import type { Candidate, Match } from "../src/core/ingest/types.ts";
import type { EmbedKind, Embedder, Snapshot, StoredFile } from "../src/core/types.ts";
import { InMemoryVectorIndex } from "../src/store/index/local.ts";
import { syncIndex } from "../src/store/index/sync.ts";

const NOW = new Date("2026-12-01T12:00:00Z");

function file(path: string, aliases: string[], body: string[]): StoredFile {
  const name = path.split("/").pop()!.replace(/\.md$/, "");
  const content = `---\nname: ${name}\ndescription: Test file.\naliases: [${aliases.join(", ")}]\nsources: [t]\n---\n${body.join("\n")}\n`;
  return { path, content, version: `v-${path}` };
}

const FILES: StoredFile[] = [
  file("areas/sales-partnerships.md", ["sales", "partnerships", "BD"], [
    "- [stated] Wellway has about 600 stores across the UK. <!-- by:t at:2026-02-24 -->",
    "- [stated] Loftrest pays £4 for each card that is activated. <!-- by:t at:2026-03-18 -->",
    "- [stated] Imogen Walsh is head of brand at Loftrest. <!-- by:t at:2026-03-18 -->",
    "- [stated] The Loftrest contract renews every January. <!-- by:t at:2026-03-18 -->",
  ]),
  file("projects/wellway-pilot/profile.md", ["Wellway pilot", "Wellway"], [
    "- [stated] The Wellway pilot is live in 85 stores. <!-- by:t at:2026-10-19 key:wellway-pilot.store-count -->",
    "- [observed] The activation rate is 9.8 percent of codes issued. <!-- by:t at:2026-10-19 -->",
  ]),
  file("projects/wellway-pilot/topics/store-rollout.md", ["store rollout", "rollout waves"], [
    "- [stated] Wave 3 added 45 stores across Scotland and the Midlands. <!-- by:t at:2026-10-19 -->",
  ]),
  file("projects/app-v2-launch/profile.md", ["app v2", "v2"], [
    "- [stated] App v2 launches on 9 February 2027, after the clinical sign-off. <!-- by:t at:2026-10-27 -->",
  ]),
  file("areas/hiring.md", ["hiring", "HR"], [
    "- [stated] A second iOS engineer will start in October 2026. <!-- by:t at:2026-04-08 -->",
    "- [stated] The second iOS engineer starts on 11 January 2027. <!-- by:t at:2026-11-12 -->",
    "- [stated] Tom Reyes is not on the support rota. <!-- by:t at:2026-06-01 -->",
    "- Payroll runs on day 25 of each month. <!-- by:t at:2026-01-01 -->",
    "- [stated] The studio has 12 desks.",
    "",
    "## History",
    "- [stated] The founding team met in a Hackney garage with 3 sofas. <!-- by:t at:2024-03-01 -->",
  ]),
  file("topics/leave-policy.md", ["leave", "holiday"], ["- [stated] Staff get 25 days of annual leave. <!-- by:t at:2026-01-05 -->"]),
  file("topics/product-analytics.md", [], ["- [stated] Members can download their sleep score as a spreadsheet. <!-- by:t at:2026-05-01 -->"]),
  // Not memory: an eval report that says exactly what a candidate says. It must never be matched or targeted.
  { path: "evals/reports/2026-w48.md", content: "- [observed] The kettle in the office is broken.\n", version: "v-e" },
];
const SNAPSHOT: Snapshot = { head: "match-test", files: FILES };

function cand(text: string, opts: Partial<Candidate> & { label?: string } = {}): Candidate {
  const { label, ...rest } = opts;
  return {
    text,
    provenance: "stated",
    source: "note/test-note",
    asOf: "2026-11-20",
    origin: { part: "section", label: label ?? "Notes", quote: text },
    ...rest,
  };
}

async function one(c: Candidate, snapshot: Snapshot = SNAPSHOT): Promise<Match> {
  const [m] = await matchCandidates([c], snapshot, { now: NOW });
  return m!;
}

describe("matchCandidates: duplicates", () => {
  it("finds a near-identical line by wording", async () => {
    const m = await one(cand("Wellway has about 600 stores across the UK"));
    expect(m.class).toBe("duplicate");
    expect(m.memory).toMatchObject({ path: "areas/sales-partnerships.md", line: 7, text: "Wellway has about 600 stores across the UK." });
    expect(m.confidence).toBeGreaterThanOrEqual(DUPLICATE_LEXICAL);
    expect(m.reason).toBe("Memory already says this (areas/sales-partnerships.md:7, written 24 Feb 2026).");
    expect(m.targetPath).toBeUndefined();
  });

  it("finds a restatement by its identifying value and two shared words", async () => {
    // As the extractor writes it under an "App v2 status" heading.
    const m = await one(cand("App v2: Launch is still 9 February 2027"));
    expect(m.class).toBe("duplicate");
    expect(m.memory?.path).toBe("projects/app-v2-launch/profile.md");
  });

  it("does not call a shared date and one shared word a duplicate", async () => {
    const snap: Snapshot = {
      head: "d",
      files: [file("projects/seed-extension/profile.md", [], ["- [stated] The target close for the extension is 31 January 2027. <!-- by:t at:2026-11-17 -->"])],
    };
    const m = await one(cand("The buying committee approved extending the pilot to 31 January 2027"), snap);
    expect(m.class).toBe("new");
  });

  it("ignores a negation about something memory does not mention", async () => {
    const snap: Snapshot = {
      head: "n",
      files: [file("areas/marketing.md", [], ["- [stated] The paid acquisition budget is £22,000 per month, split between search and social. <!-- by:t at:2026-06-23 -->"])],
    };
    const same = await one(cand("Paid budget stays at £22,000 per month, no change for December", { asOf: "2026-11-23" }), snap);
    expect(same.class).toBe("duplicate");
    // A negation of what memory says still counts as a disagreement, but one for a person: it gives no new value.
    const flipped = await one(cand("The paid acquisition budget is not split between search and social any more", { asOf: "2026-11-23" }), snap);
    expect(flipped.class).toBe("contradiction");
    expect(flipped.reason).toContain("memory says it is so and the note says it is not");
    expect(flipped.reason).toContain("only negates the memory line");
  });

  it("treats a partial date as the same date (14 September and 14 September 2026)", async () => {
    const snap: Snapshot = { head: "p", files: [file("areas/marketing.md", [], ["- [stated] The Loftrest card gives 6 months of free Premium from 14 September 2026. <!-- by:t at:2026-09-14 -->"])] };
    const m = await one(cand("The Loftrest card still gives 6 months of free Premium since 14 September"), snap);
    expect(m.class).toBe("duplicate");
  });

  it("is never a duplicate when a value differs, however alike the words", async () => {
    const m = await one(cand("Wellway has about 650 stores across the UK"));
    expect(m.class).not.toBe("duplicate");
  });
});

describe("matchCandidates: updates and contradictions", () => {
  it("proposes an update when the note is newer and the value changed, with a reason a founder can read", async () => {
    const m = await one(cand("The Wellway pilot is now live in 110 stores"));
    expect(m.class).toBe("update");
    expect(m.memory).toMatchObject({ path: "projects/wellway-pilot/profile.md", line: 7, key: "wellway-pilot.store-count", at: "2026-10-19" });
    expect(m.reason).toContain("Memory says 85 stores (projects/wellway-pilot/profile.md:7, written 19 Oct 2026); the note from 20 Nov 2026 says 110 stores.");
    expect(m.reason).toContain("The note is newer");
    expect(m.confidence).toBeGreaterThanOrEqual(SUBJECT_SAME);
  });

  it("reads 'from X to Y': the old value matching memory makes a confident update", async () => {
    const m = await one(cand("The Loftrest fee rises from £4 to £4.50 for each activated card", { asOf: "2026-11-24" }));
    expect(m.class).toBe("update");
    expect(m.memory?.text).toContain("Loftrest pays £4");
    expect(m.reason).toContain("Memory says £4 (");
    expect(m.reason).toContain("says £4.50.");
    expect(m.confidence).toBeGreaterThan(0.7);
  });

  it("flags a contradiction when the note is from the same day as the memory line", async () => {
    const m = await one(cand("The Wellway pilot is live in 110 stores", { asOf: "2026-10-19" }));
    expect(m.class).toBe("contradiction");
    expect(m.reason).toContain("The note is from the same day, so a person should decide which is right.");
  });

  it("flags a contradiction when the note is older than the memory line", async () => {
    const m = await one(cand("The Wellway pilot is live in 110 stores", { asOf: "2026-09-01" }));
    expect(m.class).toBe("contradiction");
    expect(m.reason).toContain("The note is older");
  });

  it("flags an uncertain subject match as a contradiction with a confidence below the update bar", async () => {
    const m = await one(cand("The pilot team audited shelf space in 110 stores"));
    expect(m.class).toBe("contradiction");
    expect(m.confidence).toBeGreaterThanOrEqual(SUBJECT_UNSURE);
    expect(m.confidence).toBeLessThan(SUBJECT_SAME);
    expect(m.reason).toContain("the match is uncertain");
  });

  it("treats a flipped negation as a disagreement for a person, never a supersede", async () => {
    const m = await one(cand("Tom Reyes is on the support rota"));
    expect(m.class).toBe("contradiction");
    expect(m.memory?.text).toBe("Tom Reyes is not on the support rota.");
    expect(m.reason).toContain("memory says it is not so and the note says it is");
  });

  it("supersedes the newest of several lines about the same subject", async () => {
    const m = await one(cand("The second iOS engineer's start moved to 18 January 2027", { asOf: "2026-11-26" }));
    expect(m.class).toBe("update");
    expect(m.memory?.text).toBe("The second iOS engineer starts on 11 January 2027.");
    expect(m.reason).toContain("Memory says 11 January 2027");
  });

  it("cannot update an untagged line or an undated one: both go to a person", async () => {
    const untagged = await one(cand("Payroll now runs on day 28 of each month"));
    expect(untagged.class).toBe("contradiction");
    expect(untagged.reason).toContain("no provenance tag");
    const undated = await one(cand("The studio now has 16 desks"));
    expect(undated.class).toBe("contradiction");
    expect(undated.reason).toContain("no date");
    expect(undated.reason).toContain("undated");
  });

  it("never updates or contradicts a line in a History section", async () => {
    const m = await one(cand("The founding team met in a Hackney garage with 5 sofas"));
    expect(m.class).toBe("new");
  });

  it("lowers the update bar when one value with the same unit and the same measure word changed", async () => {
    const stores = await one(cand("Wave 4 went live last week, 110 stores in total"));
    expect(stores.class).toBe("update");
    expect(stores.memory?.text).toBe("The Wellway pilot is live in 85 stores.");
    expect(stores.confidence).toBeGreaterThanOrEqual(SUBJECT_SAME);
    const snap: Snapshot = {
      head: "q",
      files: [
        file("projects/wellway-pilot/profile.md", ["Wellway pilot"], [
          "- [stated] Wellway pays Snoozly £2.50 for each activated code after the buyer asked for a lower price. <!-- by:t at:2026-09-30 -->",
        ]),
      ],
    };
    const price = await one(cand("Price drops to £2.20 per activated code from 1 December 2026"), snap);
    expect(price.class).toBe("update");
    expect(price.reason).toContain("Memory says £2.50");
    // A price per something else is not the same quantity, so the match stays uncertain.
    const other = await one(cand("Price drops to £2.20 per printed leaflet from 1 December 2026"), snap);
    expect(other.class).not.toBe("update");
  });

  it("compares clock times", async () => {
    const snap: Snapshot = {
      head: "t",
      files: [file("people/hana-sato.md", [], ["- [stated] Support is open 08:00 to 18:00 UK time, Monday to Friday. <!-- by:t at:2026-10-01 -->"])],
    };
    const later = await one(cand("Support is open 08:00 to 20:00 UK time, Monday to Friday, from 4 January 2027", { asOf: "2026-11-26" }), snap);
    expect(later.class).toBe("update");
    expect(later.reason).toContain("Memory says 18:00");
    expect(later.reason).toContain("says 20:00.");
    const same = await one(cand("Support is open 8am to 6pm UK time, Monday to Friday", { asOf: "2026-11-26" }), snap);
    expect(same.class).toBe("duplicate");
  });

  it("reads a number straight after a name as part of the name, not a quantity", async () => {
    const snap: Snapshot = {
      head: "v",
      files: [file("areas/snoozly-product.md", [], ["- [stated] Snoozly has 52,000 registered users across iOS and Android. <!-- by:t at:2026-11-16 -->"])],
    };
    const m = await one(cand("Minimum supported versions are now iOS 17 and Android 10", { asOf: "2026-12-01" }), snap);
    expect(m.class).toBe("new");
  });

  it("compares a total, not the parts that make it up", async () => {
    const snap: Snapshot = { head: "p", files: [file("areas/sales-partnerships.md", [], ["- [stated] Loftrest has 38 showrooms. <!-- by:t at:2026-03-18 -->"])] };
    const m = await one(cand("Loftrest opened 5 showrooms in Leeds, 43 showrooms in total", { asOf: "2026-11-24" }), snap);
    expect(m.class).toBe("update");
    expect(m.reason).toContain("the note from 24 Nov 2026 says 43 showrooms.");
  });

  it("never compares a limit with a plain value: a goal is not the current state", async () => {
    const snap: Snapshot = {
      head: "l",
      files: [
        file("areas/fundraising.md", [], [
          "- [stated] Runway is now 10 months at the current burn without the extension. <!-- by:t at:2026-11-12 -->",
          "- [stated] Alex wants the extension to give at least 18 months of runway. <!-- by:t at:2026-11-18 -->",
        ]),
      ],
    };
    const state = await one(cand("Runway is now 9 months at current burn without the extension"), snap);
    expect(state.class).toBe("update");
    expect(state.memory?.text).toContain("10 months");
    const goal = await one(cand("Alex now wants the extension to give at least 24 months of runway"), snap);
    expect(goal.memory?.text).toContain("at least 18 months");
  });

  it("also searches each clause that holds a value, so chatter cannot hide the line about it", async () => {
    const snap: Snapshot = {
      head: "c",
      files: [
        file("areas/customer-support.md", [], [
          "- [stated] Good news first: the new office kettle arrived this morning. <!-- by:t at:2026-10-12 -->",
          "- [stated] The new agent started this morning on the night rota. <!-- by:t at:2026-10-12 -->",
          "- [stated] The support team is 8 people. <!-- by:t at:2026-10-12 -->",
        ]),
      ],
    };
    const [m] = await matchCandidates([cand("Good news first, we're at 9 people in support now, the new agent started this morning", { asOf: "2026-11-30" })], snap, {
      now: NOW,
      topK: 1,
    });
    expect(m?.class).toBe("update");
    expect(m?.memory?.text).toBe("The support team is 8 people.");
  });

  it("only compares like with like: a percentage never contradicts a price", async () => {
    const m = await one(cand("Loftrest card activation is running at 14 percent", { asOf: "2026-11-24" }));
    expect(m.class).toBe("new");
  });

  it("keeps facts about different companies apart, however alike the wording", async () => {
    const m = await one(cand("Loftrest card activation rate is 14 percent of codes issued", { asOf: "2026-11-24" }));
    expect(m.class).toBe("new");
    expect(m.memory).toBeUndefined();
  });

  it("matches only current lines: a superseded value is not a duplicate", async () => {
    const snap: Snapshot = {
      head: "s",
      files: [
        file("areas/finance.md", [], [
          "- [stated] Monthly burn is £80,000. <!-- by:t at:2026-01-10 key:finance.burn from:2026-01-10 until:2026-06-01 superseded_by:Laaaaaaaa -->",
          "- [stated] Monthly burn is £95,000. <!-- by:t at:2026-06-01 id:Laaaaaaaa key:finance.burn from:2026-06-01 supersedes:L00000000 -->",
        ]),
      ],
    };
    const m = await one(cand("Monthly burn is £80,000"), snap);
    expect(m.class).toBe("update");
    expect(m.memory?.text).toBe("Monthly burn is £95,000.");
  });
});

describe("matchCandidates: new facts and their files", () => {
  it("files a new fact under the most specific file it names", async () => {
    const deep = await one(cand("The Wellway store rollout reached Wales in November"));
    expect(deep).toMatchObject({ class: "new", targetPath: "projects/wellway-pilot/topics/store-rollout.md" });
    expect(deep.reason).toContain('because it mentions "store-rollout".');
    const profile = await one(cand("Wellway asked for weekly shelf photos"));
    expect(profile.targetPath).toBe("projects/wellway-pilot/profile.md");
  });

  it("uses the files that already talk about the people it names", async () => {
    const m = await one(cand("Imogen Walsh prefers calls on Tuesdays"));
    expect(m).toMatchObject({ class: "new", targetPath: "areas/sales-partnerships.md" });
    expect(m.reason).toContain("where memory already talks about the people or things it names");
  });

  it("uses the closest lines before an ordinary-word alias", async () => {
    // "leave" is an alias of the leave policy, but the closest lines are the hiring plan's.
    const m = await one(cand("The second iOS engineer will leave the onboarding buddy scheme"));
    expect(m.class).toBe("new");
    expect(m.targetPath).toBe("areas/hiring.md");
  });

  it("falls back to an ordinary-word alias, then to the inbox", async () => {
    const alias = await one(cand("Holiday requests need two weeks notice"));
    expect(alias.targetPath).toBe("topics/leave-policy.md");
    const inbox = await one(cand("The kettle in the office is broken"));
    expect(inbox).toMatchObject({ class: "new", targetPath: INBOX_PATH });
    expect(inbox.reason).toContain("No file fits");
  });

  it("never matches or targets anything under evals/", async () => {
    const m = await one(cand("The kettle in the office is broken"));
    expect(m.memory).toBeUndefined();
    expect(m.targetPath?.startsWith("evals/")).toBe(false);
  });

  it("gives a confidence between 0 and 1 and keeps candidate order", async () => {
    const out = await matchCandidates(
      [cand("The kettle in the office is broken"), cand("Wellway has about 600 stores across the UK"), cand("The Wellway pilot is now live in 110 stores")],
      SNAPSHOT,
      { now: NOW },
    );
    expect(out.map((m) => m.class)).toEqual(["new", "duplicate", "update"]);
    for (const m of out) {
      expect(m.confidence).toBeGreaterThanOrEqual(0);
      expect(m.confidence).toBeLessThanOrEqual(1);
    }
    expect(await matchCandidates([], SNAPSHOT, { now: NOW })).toEqual([]);
  });

  it("handles an empty memory", async () => {
    const m = await one(cand("Wellway has about 600 stores"), { head: "empty", files: [] });
    expect(m).toMatchObject({ class: "new", targetPath: INBOX_PATH });
  });
});

/**
 * An embedder that knows two phrasings mean the same: words in one synonym group share a bucket, so
 * "download the sleep score as a spreadsheet" and "export the rest rating as a CSV file" embed alike
 * although they share almost no words.
 */
class SynonymEmbedder implements Embedder {
  readonly model = "test/synonyms";
  readonly dimensions = 16;
  private readonly groups = [
    ["download", "export", "downloads", "exports"],
    ["sleep", "rest"],
    ["score", "rating"],
    ["spreadsheet", "csv", "file"],
    ["members", "users", "customers"],
  ];

  async embed(texts: string[], _kind: EmbedKind): Promise<Float32Array[]> {
    return texts.map((t) => {
      const v = new Float32Array(this.dimensions);
      for (const w of t.toLowerCase().match(/[a-z]+/g) ?? []) {
        const g = this.groups.findIndex((words) => words.includes(w));
        if (g >= 0) v[g] = (v[g] ?? 0) + 1;
      }
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}

describe("matchCandidates: hybrid retrieval", () => {
  async function deps() {
    const embedder = new SynonymEmbedder();
    const index = new InMemoryVectorIndex();
    await syncIndex(buildCorpus(SNAPSHOT, NOW), embedder, index);
    return { embedder, index };
  }
  const paraphrase = "Users can export their rest rating as a CSV file";

  it("finds a paraphrased duplicate by meaning when an embedder is configured", async () => {
    const [m] = await matchCandidates([cand(paraphrase)], SNAPSHOT, { now: NOW, deps: await deps() });
    expect(m?.class).toBe("duplicate");
    expect(m?.memory?.text).toBe("Members can download their sleep score as a spreadsheet.");
    expect(m?.confidence).toBeGreaterThanOrEqual(DUPLICATE_DENSE);
  });

  it("calls the same paraphrase new without the embedder (lexical only)", async () => {
    const [m] = await matchCandidates([cand(paraphrase)], SNAPSHOT, { now: NOW });
    expect(m?.class).toBe("new");
  });

  it("does not let meaning alone hide a fact that adds a value", async () => {
    const [m] = await matchCandidates([cand("Users can export their rest rating as a CSV file since 3 March 2026")], SNAPSHOT, { now: NOW, deps: await deps() });
    expect(m?.class).toBe("new");
  });
});

describe("shortDate", () => {
  it("writes ISO dates the way a reviewer reads them", () => {
    expect(shortDate("2026-10-19")).toBe("19 Oct 2026");
    expect(shortDate("2027-01-01")).toBe("1 Jan 2027");
    expect(shortDate("next week")).toBe("next week");
  });
});

describe("matchCandidates: safety rules", () => {
  const at = (path: string, aliases: string[], lines: string[]): StoredFile => file(path, aliases, lines);
  const snap = (...files: StoredFile[]): Snapshot => ({ head: "s", files });

  describe("entity agreement", () => {
    const press = at("projects/app-v2-launch/topics/release-plan.md", [], [
      "- [stated] The press agency Marlow and Pine is retained at £4,000 per month. <!-- by:t at:2026-10-27 -->",
    ]);
    const maya = at("people/maya-lindqvist.md", ["Maya", "Dr Maya Lindqvist"], ["- [stated] Dr Maya Lindqvist's retainer is £1,500 per month. <!-- by:t at:2025-11-18 -->"]);

    it("never updates a line about a different named party, and finds the right party's line instead", async () => {
      const c = cand("Dr Maya Lindqvist's retainer goes up to £2,000 per month", { asOf: "2026-11-26" });
      const right = await one(c, snap(press, maya));
      expect(right).toMatchObject({ class: "update", memory: { path: "people/maya-lindqvist.md" } });
      const alone = await one(c, snap(press));
      expect(alone.class).toBe("new");
      expect(alone.memory).toBeUndefined();
    });

    it("tells two products apart: a Premium price is not the Sleep Coach price", async () => {
      const s = snap(
        at("projects/sleep-coach/topics/pricing.md", ["Sleep Coach pricing"], ["- [stated] Sleep Coach costs £8.99 per month. <!-- by:t at:2026-11-12 -->"]),
        at("areas/snoozly-product.md", [], ["- [stated] Premium costs £5.99 per month. <!-- by:t at:2026-04-20 -->"]),
      );
      const m = await one(cand("Snoozly Premium costs £9.99 per month", { asOf: "2026-11-26" }), s);
      expect(m).toMatchObject({ class: "update", memory: { text: "Premium costs £5.99 per month." } });
    });

    it("counts a project file's subject as named by its lines, mentioned by any of the project's names", async () => {
      const s = snap(at("projects/app-v2-launch/profile.md", ["app v2", "Project Dawn"], ["- [stated] Feature freeze for app v2 is 12 January 2027. <!-- by:t at:2026-10-27 -->"]));
      const named = await one(cand("Feature freeze for app v2 moves to 19 January 2027 because the Sleep Coach scripts are late", { asOf: "2026-11-30" }), s);
      expect(named.class).toBe("update");
      const other = await one(cand("Feature freeze for Loftrest moves to 19 January 2027", { asOf: "2026-11-30" }), s);
      expect(other.class).not.toBe("update");
    });

    it("does not count places or the people who reported a fact against agreement", async () => {
      const pilot = snap(at("projects/wellway-pilot/profile.md", ["Wellway pilot", "Wellway"], ["- [stated] The Wellway pilot is live in 85 stores. <!-- by:t at:2026-10-19 -->"]));
      // "South East" and "Wales" are where, not who: without that rule they would disagree with the Wellway file.
      const wave = await one(cand("The pilot went live in 25 more stores in the South East and Wales, 110 stores in total"), pilot);
      expect(wave).toMatchObject({ class: "update", memory: { text: "The Wellway pilot is live in 85 stores." } });
      const reported = await one(cand("The buyer Fiona confirmed that the pilot is live in 120 stores"), pilot);
      expect(reported).toMatchObject({ class: "update", memory: { text: "The Wellway pilot is live in 85 stores." } });
    });
  });

  describe("coverage: superseding must not close what the note does not say", () => {
    const deal = at("areas/sales-partnerships.md", [], [
      "- [stated] Loftrest pays £4 for each card that is activated and the Loftrest contact is Imogen Walsh. <!-- by:t at:2026-03-18 -->",
      "- [stated] Loftrest, the mattress brand with 38 showrooms, signed a bundle deal on 9 January 2026. <!-- by:t at:2026-03-18 -->",
      "- [stated] First response SLA is 8 working hours, set by Hana Sato after the autumn hires. <!-- by:t at:2026-09-01 -->",
    ]);

    it("holds an update whose old line has another clause the note does not cover", async () => {
      const m = await one(cand("Loftrest's fee rises to £4.50 for each activated card"), snap(deal));
      expect(m.class).toBe("update");
      expect(m.hold).toContain('"the Loftrest contact is Imogen Walsh"');
    });

    it("holds an update whose old line gives a value the note neither repeats nor replaces", async () => {
      const m = await one(cand("Loftrest opened three more showrooms and now has 41 showrooms"), snap(deal));
      expect(m.class).toBe("update");
      expect(m.hold).toContain('"9 January 2026"');
    });

    it("lets an update through when the old line only says who set the old value", async () => {
      const m = await one(cand("First response SLA is 4 working hours"), snap(deal));
      expect(m).toMatchObject({ class: "update", memory: { text: expect.stringContaining("8 working hours") } });
      expect(m.hold).toBeUndefined();
    });

    it("holds an update when a newer line gives the same quantity", async () => {
      const s = snap(
        at("areas/finance.md", [], ["- [stated] Runway is 16 months at the current burn rate. <!-- by:t at:2026-05-04 -->"]),
        at("areas/fundraising.md", [], ["- [stated] Runway is now 10 months at the current burn without the extension. <!-- by:t at:2026-11-12 -->"]),
      );
      const m = await one(cand("Runway 12 months, from the sheet dated 9 November", { asOf: "2026-11-26" }), s);
      expect(m.memory?.path).toBe("areas/finance.md");
      expect(m.hold).toContain("Memory has a newer line on this, areas/fundraising.md:7");
    });
  });

  describe("opinions, closed lines and values", () => {
    const feedback = at("projects/wellway-pilot/topics/buyer-feedback.md", [], [
      "- [inferred] Giving Wellway a 90 day exclusivity window would cost little. <!-- by:t at:2026-11-10 -->",
    ]);

    it("never treats a stated fact as a new version of an opinion", async () => {
      const m = await one(cand("Snoozly grants Wellway a 60 day exclusivity window"), snap(feedback));
      expect(m.class).toBe("new");
    });

    it("sends an opinion that disagrees with an opinion to a person", async () => {
      const m = await one(cand("Giving Wellway a 120 day exclusivity window would cost little"), snap(feedback));
      expect(m.class).toBe("contradiction");
      expect(m.reason).toContain("opinion, preference or goal");
    });

    it("never matches a line that is closed or already set to close", async () => {
      const s = snap(at("areas/hiring.md", [], [
        "- [stated] There are 6 open roles. <!-- by:t at:2026-11-01 until:2027-01-01 superseded_by:Lc0ffee00 -->",
        "- [stated] There are 9 open roles. <!-- by:t at:2026-11-20 id:Lc0ffee00 from:2027-01-01 supersedes:L00000000 -->",
      ]));
      const m = await one(cand("There are now 7 open roles", { asOf: "2026-11-25" }), s);
      expect(m.class).not.toBe("update");
      expect(m.class).not.toBe("contradiction");
    });

    it("never calls a line with another address a duplicate, however alike the words", async () => {
      const s = snap(at("profile.md", ["Alex"], ["- [stated] Alex's work email is alex@snoozly.example and his diary is Google Calendar. <!-- by:t at:2025-01-14 -->"]));
      const m = await one(cand("Alex's work email is alex@newco.example and his diary is Google Calendar"), s);
      expect(m.class).toBe("update");
      expect(m.reason).toContain("alex@snoozly.example");
      const same = await one(cand("Alex's work email is alex@snoozly.example and his diary is Google Calendar"), s);
      expect(same.class).toBe("duplicate");
    });

    it("reads a past-tense value as the line's value unless a newer one stands beside it", async () => {
      const s = snap(at("areas/customer-support.md", [], ["- [observed] CSAT for September 2026 was 91 percent. <!-- by:t at:2026-10-12 -->"]));
      const restated = await one(cand("First, your CSAT for September 2026 came out at 91 percent on our report"), s);
      expect(restated.class).toBe("duplicate");
      const changed = await one(cand("CSAT for September 2026 was 91 percent and is now 94 percent"), s);
      expect(changed.class).toBe("update");
    });

    it("reads a number before a plural noun as a count, even after a capitalised word", async () => {
      const s = snap(at("areas/fundraising.md", [], ["- [stated] Runway is now 10 months at the current burn. <!-- by:t at:2026-11-12 -->"]));
      const m = await one(cand("Runway 12 months at the current burn, per the board pack"), s);
      expect(m.class).toBe("update");
    });

    it("flags a new fact that gives another value of the same measure as a similar line, rather than adding a second value", async () => {
      const s = snap(at("areas/marketing.md", [], ["- [stated] Weekly trial conversion is 4 percent across paid social channels. <!-- by:t at:2026-10-12 -->"]));
      const m = await one(cand("Trial conversion 6 percent, per the finance review sheet"), s);
      expect(m).toMatchObject({ class: "contradiction", memory: { path: "areas/marketing.md" } });
      expect(m.reason).toContain("adding the note's value would leave both standing");
    });
  });

  describe("cost", () => {
    it("holds a candidate too long to be one memory line without reading it", async () => {
      const text = `Snoozly costs ${"5 ".repeat(40_000)}pounds`;
      const started = Date.now();
      const m = await one(cand(text));
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(m).toMatchObject({ class: "new", confidence: 0, hold: expect.stringContaining("cannot be one memory line") });
    });

    it("reads a line of the longest writable length, full of values, in linear time", async () => {
      const text = `Snoozly costs ${"£5 and 3 stores, ".repeat(115)}`;
      expect(text.length).toBeLessThanOrEqual(2_000);
      const started = Date.now();
      await one(cand(text));
      expect(Date.now() - started).toBeLessThan(1_000);
    });
  });
});

describe("matchCandidates: another organisation's own subject", () => {
  // Snoozly is ours (profile.md comes back to it); Quillby is a partner with its own project file.
  const PROFILE = file("profile.md", ["Alex Example", "Alex"], [
    "- [stated] Alex Example runs Snoozly Ltd from London. <!-- by:t at:2025-01-14 -->",
    "- [stated] Snoozly Ltd has 25 staff. <!-- by:t at:2026-10-05 -->",
  ]);
  const OPS = file("areas/operations.md", ["ops"], ["- [stated] The warehouse team is 9 people. <!-- by:t at:2026-09-01 -->"]);
  const QUILLBY = file("projects/quillby-deal/profile.md", ["Quillby deal", "Quillby"], [
    "- [stated] Quillby is a garden centre chain with 40 sites. <!-- by:t at:2026-08-01 -->",
  ]);
  const base: Snapshot = { head: "own", files: [PROFILE, OPS, QUILLBY] };

  it("never lets the other side's 'their team' update our own unqualified line, and files it as new about them", async () => {
    const m = await one(cand("Bea said their warehouse team is 30 people", { provenance: "observed", label: "Quillby", asOf: "2026-11-20" }), base);
    expect(m).toMatchObject({ class: "new", targetPath: "projects/quillby-deal/profile.md" });
    expect(m.memory).toBeUndefined();
    expect(m.reason).toContain('the other party\'s own ("their warehouse team")');
  });

  it("never calls it a duplicate of our own line either, even with the same value", async () => {
    const same: Snapshot = { head: "own-dup", files: [PROFILE, file("areas/operations.md", [], ["- [stated] The warehouse team is 30 people. <!-- by:t at:2026-09-01 -->"]), QUILLBY] };
    const m = await one(cand("Bea said their warehouse team is 30 people", { provenance: "observed", label: "Quillby" }), same);
    expect(m.class).toBe("new");
  });

  it("treats a named other organisation's possessive the same way, whoever says it", async () => {
    const m = await one(cand("Quillby's warehouse team is now 30 people", { asOf: "2026-11-20" }), base);
    expect(m).toMatchObject({ class: "new", targetPath: "projects/quillby-deal/profile.md" });
    expect(m.reason).toContain("Quillby's own");
  });

  it("still updates a line that names that organisation", async () => {
    const theirs: Snapshot = {
      head: "own-q",
      files: [PROFILE, OPS, file("projects/quillby-deal/profile.md", ["Quillby deal", "Quillby"], ["- [observed] Quillby's warehouse team is 25 people. <!-- by:t at:2026-08-01 -->"])],
    };
    const m = await one(cand("Bea said their warehouse team is now 30 people", { provenance: "observed", label: "Quillby", asOf: "2026-11-20" }), theirs);
    expect(m).toMatchObject({ class: "update", memory: { path: "projects/quillby-deal/profile.md" } });
  });

  it("leaves our own facts alone: 'their' from our side, our company's possessive and plain lines still update", async () => {
    for (const c of [
      cand("The warehouse team is now 11 people", { asOf: "2026-11-20" }),
      cand("Snoozly's warehouse team is now 11 people", { asOf: "2026-11-20" }),
      cand("The packers said their warehouse team is now 11 people", { asOf: "2026-11-20" }),
    ]) {
      const m = await one(c, base);
      expect(m, c.text).toMatchObject({ class: "update", memory: { path: "areas/operations.md" } });
      expect(m.reason, c.text).not.toContain("own organisation");
    }
  });
});

describe("matchCandidates: a newer line elsewhere in memory", () => {
  const PLAN = file("projects/kestrel-launch/profile.md", ["Kestrel launch", "Kestrel"], [
    "- [stated] The launch runs until 31 March 2027. <!-- by:t at:2026-03-01 -->",
  ]);
  const MOVED = "- [stated] The Kestrel launch has been moved to 30 April 2027. <!-- by:t at:2026-11-25 -->";
  const REVIEW = "- [stated] The Kestrel launch review is on 15 December 2026. <!-- by:t at:2026-11-26 -->";
  const withPartners = (...lines: string[]): Snapshot => ({ head: `newer-${lines.length}`, files: [PLAN, file("areas/partners.md", [], lines)] });
  const note = (asOf: string, value = "15 May 2027"): Candidate => cand(`The launch will now run to ${value}`, { asOf });

  it("classes a note older than memory's newest line on the subject as a contradiction against that line, never a supersede", async () => {
    const m = await one(note("2026-11-20"), withPartners(MOVED));
    expect(m).toMatchObject({ class: "contradiction", memory: { path: "areas/partners.md", text: "The Kestrel launch has been moved to 30 April 2027." } });
    expect(m.reason).toContain("Memory has a newer line on this than the note from 20 Nov 2026");
    expect(m.reason).toContain("cannot replace projects/kestrel-launch/profile.md:7");
  });

  it("calls it a duplicate when the newer line already gives the note's value", async () => {
    const m = await one(note("2026-11-20"), withPartners("- [stated] The Kestrel launch has been moved to 15 May 2027. <!-- by:t at:2026-11-25 -->"));
    expect(m).toMatchObject({ class: "duplicate", memory: { path: "areas/partners.md" } });
  });

  it("still proposes the update when the note is newer than every line on the subject", async () => {
    const m = await one(note("2026-11-28"), withPartners(MOVED));
    expect(m).toMatchObject({ class: "update", memory: { path: "projects/kestrel-launch/profile.md" } });
  });

  it("is not stopped by a newer date about something else on the same project", async () => {
    const m = await one(note("2026-11-20"), withPartners(REVIEW));
    expect(m).toMatchObject({ class: "update", memory: { path: "projects/kestrel-launch/profile.md" } });
  });
});

describe("matchCandidates: second-hand reports in reasons", () => {
  it("says a second-hand fact is second hand whatever its class, and only once", async () => {
    const dup = await one(cand("Wellway has about 600 stores across the UK", { secondHand: true, provenance: "observed" }));
    expect(dup.class).toBe("duplicate");
    expect(dup.reason).toContain("passes this on second hand");
    const upd = await one(cand("The Wellway pilot is now live in 110 stores", { secondHand: true, provenance: "observed", asOf: "2026-11-20" }));
    expect(upd.class).toBe("contradiction");
    expect(upd.reason.match(/second hand/g)).toHaveLength(1);
  });
});
