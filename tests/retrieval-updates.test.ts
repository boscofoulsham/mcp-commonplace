import { describe, expect, it } from "vitest";
import { compareAge, findOutdated, looksLikeUpdate, type UpdateLine } from "../src/core/retrieval/index.ts";
import type { RetrievalDoc } from "../src/core/types.ts";

const line = (text: string, over: Partial<UpdateLine> = {}): UpdateLine => ({ text, tag: "stated", path: "areas/shop.md", fileName: "shop", ...over });
const flagged = (older: string, newer: string, a: Partial<UpdateLine> = {}, b: Partial<UpdateLine> = {}): boolean => looksLikeUpdate(line(older, a), line(newer, b));

let n = 0;
function doc(text: string, at: string | undefined, over: Partial<RetrievalDoc> = {}): RetrievalDoc {
  const lineId = `L${String(++n).padStart(8, "0")}`;
  return {
    id: `areas/shop.md#${lineId}`,
    path: "areas/shop.md",
    line: n,
    lineId,
    text,
    tag: "stated",
    ...(at ? { at } : {}),
    stale: false,
    version: "v",
    fileName: "shop",
    aliases: [],
    description: "",
    fileLevel: false,
    ...over,
  };
}

describe("looksLikeUpdate", () => {
  it.each([
    ["money", "The pillow costs 29 pounds.", "The pillow now costs £35."],
    ["percent", "Churn is 6 percent a month.", "Monthly churn is down to 4%."],
    ["date", "The lease ends on 3 June.", "The lease ends on June 30."],
    ["time", "Night mode turns on at 21:00.", "Night mode turns on at 8pm."],
    ["count in words", "The mobile team has four engineers.", "The mobile team has 6 engineers."],
    ["from old to new", "The rate limit is 60 requests a minute.", "We raised the rate limit from 60 to 120 requests a minute."],
    ["role", "Farid leads the design team.", "Greta leads the design team."],
    ["tool", "Error tracking runs on Trackly.", "Error tracking moved to Faultline."],
    ["status", "The referral programme is live.", "The referral programme is paused."],
    ["negation", "Personal devices are allowed for work email.", "Personal devices are no longer allowed for work email."],
    ["one holder, no word of change", "The podcast host is Rina Cole.", "The podcast host is Jude Amari."],
    ["a list, but the newer line says it replaces", "Our courier partner is Swiftbox.", "We switched courier partner to Parcelhop."],
    ["a call that moved", "Call with Dana Pell on 6 May.", "The call with Dana Pell was pushed to 9 May."],
    ["a weekday that moved", "The team meets on Tuesday.", "The team now meets on Thursday."],
    ["paid as an adjective", "Sam's paid ad budget is 8,000 pounds.", "Sam's paid ad budget is 9,000 pounds."],
  ])("pairs a new value: %s", (_kind, older, newer) => {
    expect(flagged(older, newer)).toBe(true);
  });

  it.each([
    ["wholesale and retail", "The wholesale price of the pillow is 14 pounds.", "The retail price of the pillow is 29 pounds."],
    ["one names a narrower thing", "The pillow costs 29 pounds.", "The pillow case costs 9 pounds."],
    ["now, about a wider thing", "The pillow case costs 9 pounds.", "The pillow now costs 35 pounds."],
    ["raised from a value the older line does not hold", "The rate limit for guests is 20 requests a minute.", "The rate limit was raised from 60 to 120 requests a minute."],
    ["two people", "Rina works four days a week.", "Jude works three days a week."],
    ["two people, only the name differs", "Rina works from Cardiff.", "Jude works from Cardiff."],
    ["two projects", "The podcast launches on 2 March.", "The referral scheme launches on 9 April."],
    ["two months", "September churn was 4 percent.", "October churn was 5 percent."],
    ["numbered things", "P1 incidents are answered in 15 minutes.", "P2 incidents are answered in 60 minutes."],
    ["two events", "We met Dana Pell on 3 March.", "We met Dana Pell on 14 April."],
    ["same value, other words", "The free trial is 7 days long.", "The free trial lasts 7 days."],
    ["two values of different kinds", "The referral reward is 5 pounds.", "The referral reward is paid within 30 days."],
    ["a limit and a size", "No more than two people from one team may be away.", "The team is 18 people."],
    ["customers add up", "Snoozly's customers include Harlow.", "Snoozly's customers include Penrose."],
    ["one more shop, with now", "Snoozly is stocked by Harlow Stores.", "Snoozly is now stocked by Penrose Chemists."],
    ["one more, with now", "Rina mentors Jude.", "Rina now mentors Ivo."],
    ["one more, with also", "The podcast is hosted by Rina.", "The podcast is also hosted by Jude."],
    ["another order", "Order of 500 units placed with Hanbury.", "Order of 800 units placed with Hanbury."],
    ["another call", "Call with Dana Pell on 6 May.", "Call with Dana Pell on 20 May."],
    ["another payment", "Farid paid Hanbury 500 pounds.", "Farid paid Hanbury 800 pounds."],
    ["another weekday", "Yoga class on Wednesday.", "Yoga class on Saturday."],
    ["two currencies", "The blanket costs 60 pounds.", "The blanket costs 70 euros."],
    ["same text", "The pillow costs 29 pounds.", "The pillow costs 29 pounds."],
  ])("leaves apart: %s", (_kind, older, newer) => {
    expect(flagged(older, newer)).toBe(false);
  });

  it("uses where a line is filed", () => {
    const a = "Works four days a week.";
    const b = "Works three days a week.";
    const rina = { path: "people/rina-cole.md", fileName: "Rina Cole" };
    const jude = { path: "people/jude-amari.md", fileName: "Jude Amari" };
    expect(flagged(a, b, rina, rina)).toBe(true);
    expect(flagged(a, b, rina, jude)).toBe(false);
    // In another file the line must say whom it is about.
    expect(flagged(a, "The designer works three days a week.", rina)).toBe(false);
    expect(flagged("Rina works four days a week.", "Rina works three days a week.", rina)).toBe(true);
    expect(flagged("The budget is 4,000 pounds.", "The budget is 9,000 pounds.", { path: "projects/podcast/profile.md", fileName: "podcast" }, { path: "projects/pillow/profile.md", fileName: "pillow" })).toBe(false);
  });

  it("does not pair short lines under different headings", () => {
    expect(flagged("The price is 14 pounds.", "The price is 29 pounds.", { section: "Wholesale" }, { section: "Retail" })).toBe(false);
    expect(flagged("The price is 14 pounds.", "The price is 29 pounds.", { section: "Retail" }, { section: "Retail" })).toBe(true);
  });

  it("goes by the topic key when both lines have one", () => {
    expect(flagged("The pillow costs 29 pounds.", "The pillow costs 35 pounds.", { key: "pillow.price" }, { key: "pillow.cost" })).toBe(false);
    expect(flagged("Launch in spring.", "We ship on 3 March.", { key: "app.launch" }, { key: "app.launch" })).toBe(true);
  });

  it("does not compare very long lines, and stays fast on odd input", () => {
    const long = `The pillow costs 29 pounds. ${"word ".repeat(100)}`;
    expect(flagged(long, "The pillow costs 35 pounds.")).toBe(false);
    const start = performance.now();
    for (const s of ["1".repeat(400), "£1,".repeat(130), "moved from ".repeat(36), "raised ".repeat(57), "9 am ".repeat(80)]) flagged(s, `${s.slice(0, 390)}x`);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("compareAge", () => {
  it("prefers from: over at:, and does not guess between equal or missing dates", () => {
    expect(compareAge(doc("x", "2026-01-01"), doc("y", "2026-02-01"))).toBe(-1);
    expect(compareAge(doc("x", "2026-03-01", { from: "2026-01-01" }), doc("y", "2026-02-01"))).toBe(-1);
    expect(compareAge(doc("x", "2026-01-01"), doc("y", "2026-01-01"))).toBe(0);
    expect(compareAge(doc("x", undefined), doc("y", undefined))).toBe(0);
  });

  it("takes an undated line as older only when a dated one stands below it in the same file", () => {
    expect(compareAge(doc("x", undefined, { line: 5 }), doc("y", "2026-02-01", { line: 9 }))).toBe(-1);
    expect(compareAge(doc("y", "2026-02-01", { line: 9 }), doc("x", undefined, { line: 5 }))).toBe(1);
    expect(compareAge(doc("x", undefined, { line: 9 }), doc("y", "2026-02-01", { line: 5 }))).toBe(0);
    expect(compareAge(doc("x", undefined, { line: 5, path: "areas/a.md" }), doc("y", "2026-02-01", { line: 9 }))).toBe(0);
  });
});

describe("findOutdated", () => {
  it("maps every older value to the newest one", () => {
    const [a, b, c, other] = [
      doc("The pillow costs 29 pounds.", "2026-01-01"),
      doc("The pillow costs 31 pounds.", "2026-02-01"),
      doc("The pillow costs 35 pounds.", "2026-03-01"),
      doc("The blanket costs 60 pounds.", "2026-03-01"),
    ];
    const out = findOutdated([c!, a!, other!, b!]);
    expect([...out].map(([id, d]) => [id, d.id]).sort()).toEqual([[a!.id, c!.id], [b!.id, c!.id]].sort());
  });

  it("leaves out history sections, file-level docs, same-day lines, and an inferred line against a stated one", () => {
    const old = "The pillow costs 29 pounds.";
    const next = "The pillow costs 35 pounds.";
    expect(findOutdated([doc(old, "2026-01-01", { section: "History" }), doc(next, "2026-02-01")]).size).toBe(0);
    expect(findOutdated([doc(old, "2026-01-01", { fileLevel: true }), doc(next, "2026-02-01")]).size).toBe(0);
    expect(findOutdated([doc(old, "2026-02-01"), doc(next, "2026-02-01")]).size).toBe(0);
    expect(findOutdated([doc(old, "2026-01-01"), doc(next, "2026-02-01", { tag: "inferred" })]).size).toBe(0);
    expect(findOutdated([doc(old, "2026-01-01", { tag: "inferred" }), doc(next, "2026-02-01")]).size).toBe(1);
  });
});
