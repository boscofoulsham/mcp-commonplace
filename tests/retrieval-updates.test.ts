import { describe, expect, it } from "vitest";
import { compareAge, findUpdates, gradeUpdate, type UpdateGrade, type UpdateLine } from "../src/core/retrieval/index.ts";
import type { RetrievalDoc } from "../src/core/types.ts";

const line = (text: string, over: Partial<UpdateLine> = {}): UpdateLine => ({ text, tag: "stated", path: "areas/shop.md", fileName: "shop", ...over });
const grade = (older: string, newer: string, a: Partial<UpdateLine> = {}, b: Partial<UpdateLine> = {}): UpdateGrade | undefined => gradeUpdate(line(older, a), line(newer, b));
const paired = (...args: Parameters<typeof grade>): boolean => grade(...args) !== undefined;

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

describe("gradeUpdate", () => {
  it.each([
    ["money", "The pillow costs 29 pounds.", "The pillow now costs £35."],
    ["percent", "Churn is 6 percent a month.", "Churn is 4% a month."],
    ["time", "Night mode turns on at 21:00.", "Night mode now turns on at 8pm."],
    ["a day that moved", "The Kids launch is on 5 May 2027.", "The Kids launch was pushed from 5 May 2027 to 9 June 2027."],
    ["count in words", "The mobile team has four engineers.", "The mobile team has 6 engineers."],
    ["from old to new", "The rate limit is 60 requests a minute.", "We raised the rate limit from 60 to 120 requests a minute."],
    ["status", "The referral programme is live.", "The referral programme is paused."],
    ["negation", "Personal devices are allowed for work email.", "Personal devices are no longer allowed for work email."],
    ["paid as an adjective", "Sam's paid ad budget is 8,000 pounds.", "Sam's paid ad budget is 9,000 pounds."],
  ])("asks about a new value, however sure the words look: %s", (_kind, older, newer) => {
    expect(grade(older, newer)).toBe("check");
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
    ["a numbered thing and a change", "Flat 4 rent is 900 pounds.", "Flat 7 rent went up to 950 pounds."],
    ["same text", "The pillow costs 29 pounds.", "The pillow costs 29 pounds."],
  ])("leaves apart: %s", (_kind, older, newer) => {
    expect(grade(older, newer)).toBeUndefined();
  });

  it("never folds because of wording, whatever the file or heading", () => {
    const [a, b] = ["The delivery box costs 14 pounds.", "The delivery box costs 29 pounds."];
    expect(grade(a, b)).toBe("check");
    expect(grade(a, b, { path: "areas/wholesale.md" }, { path: "areas/retail.md" })).toBe("check");
    expect(grade(a, b, { section: "Wholesale" }, { section: "Retail" })).toBe("check");
    expect(grade(a, b, { key: "box.price" })).toBe("check");
  });

  // Both may be true, or only world knowledge can tell, so the calling agent judges: never folded.
  it.each([
    ["date", "The lease ends on 3 June.", "The lease ends on June 30."],
    ["role", "Farid leads the design team.", "Greta leads the design team."],
    ["tool", "Error tracking runs on Trackly.", "Error tracking moved to Faultline."],
    ["one holder, no word of change", "The podcast host is Rina Cole.", "The podcast host is Jude Amari."],
    ["a list, but the newer line says it replaces", "Our courier partner is Swiftbox.", "We switched courier partner to Parcelhop."],
    ["a weekday that moved", "The team meets on Tuesday.", "The team now meets on Thursday."],
    ["a call that moved", "Call with Dana Pell on 6 May.", "The call with Dana Pell was pushed to 9 May."],
    ["two holders of one thing", "Rina handles Harlow invoices.", "Farid handles Harlow invoices."],
    ["a word of change, and something more", "Receipts must be uploaded within 30 days.", "Receipts must now be uploaded within 14 days, or the claim is refused."],
    ["a change for some", "Personal devices are allowed.", "Personal devices are no longer allowed abroad."],
    ["a brother", "Rina's brother is Tom.", "Rina's brother is Sam."],
    ["a dog", "Rina's dog is Rex.", "Rina's dog is Bella."],
    ["an advisor", "Snoozly's advisor is Dana Pell.", "Snoozly's advisor is Ivo Marsh."],
    ["an event that no word list knows", "Farid lent Jude 50 pounds.", "Farid lent Jude 80 pounds."],
    ["the next event", "The fire drill is on 2 April.", "The fire drill is on 8 October."],
    ["the value names the thing", "The 40 litre bag is back in stock.", "The 60 litre bag is back in stock."],
    ["at least and at most", "Workshops hold at least 6 people.", "Workshops hold at most 20 people."],
    ["his and her", "His rent is 700 pounds.", "Her rent is 900 pounds."],
    ["there and back", "The train from Leeds to Bristol takes 4 hours.", "The train from Bristol to Leeds takes 5 hours."],
    ["who owes whom", "Harlow owes Orbell 300 pounds.", "Orbell owes Harlow 120 pounds."],
    ["price and making cost", "The pillow costs 29 pounds.", "The pillow costs 12 pounds to make."],
    ["price and running cost", "The van costs 9,000 pounds.", "The van costs 40 pounds to run."],
    ["rent and its rise", "The rent is 900 pounds.", "The rent goes up by 50 pounds."],
    ["set-up and use", "The machine takes 20 minutes to set up.", "The machine takes 5 minutes to use."],
    ["to and from", "The bus to work takes 20 minutes.", "The bus from work takes 35 minutes."],
    ["to and from a place", "The walk to the station takes 10 minutes.", "The walk from the station takes 15 minutes."],
    ["price and set-up cost", "The stall costs 60 pounds.", "The stall costs 25 pounds to set up."],
    ["another time of day", "The ferry is at 9:05.", "The ferry is at 11:35."],
    ["who is meant is unknown", "It costs 20 pounds with delivery.", "It costs 45 pounds with delivery."],
    ["one of several", "One of the lamps costs 20 pounds.", "One of the lamps costs 45 pounds."],
  ])("leaves to the agent: %s", (_kind, older, newer) => {
    expect(grade(older, newer)).toBe("check");
  });

  it.each([
    ["Delivery costs 4 pounds.", "Delivery costs 9 pounds for express."],
    ["The warranty is 2 years.", "The warranty is 5 years for business buyers."],
    ["The shop opens at 9am.", "The shop opens at 11am on Sundays."],
    ["The discount is 10 percent.", "The discount is 20 percent for nurses."],
    ["Refunds take 5 days.", "Refunds take 10 days for card payments."],
    ["The shop is open.", "The shop is closed on bank holidays."],
    ["Guests are allowed in the studio.", "Guests are not allowed in the studio overnight."],
    ["Dana manages the Harlow account.", "Ivo manages the Penrose account."],
    ["Greta owns the Bristol launch.", "Jude owns the Cardiff launch."],
  ])("says nothing about a rule and its exception, or two holders of two things: %s | %s", (older, newer) => {
    expect(grade(older, newer)).toBeUndefined();
  });

  it("pairs two values of the same exception", () => {
    expect(grade("Delivery costs 9 pounds for express.", "Delivery costs 11 pounds for express.")).toBe("check");
  });

  it("uses where a line is filed", () => {
    const a = "Works four days a week.";
    const b = "Works three days a week.";
    const rina = { path: "people/rina-cole.md", fileName: "Rina Cole" };
    const jude = { path: "people/jude-amari.md", fileName: "Jude Amari" };
    expect(paired(a, b, rina, rina)).toBe(true);
    expect(paired(a, b, rina, jude)).toBe(false);
    // In another file the line must say whom it is about.
    expect(paired(a, "The designer works three days a week.", rina)).toBe(false);
    expect(paired("Rina works four days a week.", "Rina works three days a week.", rina)).toBe(true);
    expect(paired("The budget is 4,000 pounds.", "The budget is 9,000 pounds.", { path: "projects/podcast/profile.md", fileName: "podcast" }, { path: "projects/pillow/profile.md", fileName: "pillow" })).toBe(false);
  });

  it("does not pair short lines under different headings", () => {
    expect(paired("The price is 14 pounds.", "The price is 29 pounds.", { section: "Wholesale" }, { section: "Retail" })).toBe(false);
    expect(paired("The price is 14 pounds.", "The price is 29 pounds.", { section: "Retail" }, { section: "Retail" })).toBe(true);
  });

  it("folds only one key in one file, dotted or not", () => {
    for (const key of ["app.launch", "launch"]) expect(grade("Launch in spring.", "We ship on 3 March.", { key }, { key })).toBe("same_key");
    expect(grade("The pillow costs 29 pounds.", "The pillow costs 35 pounds.", { key: "pillow.price" }, { key: "pillow.cost" })).toBeUndefined();
  });

  it.each([
    ["two people", "birthday", "people/tomas.md", "Tomas's birthday is 4 March.", "people/greta.md", "Greta's birthday is 9 June."],
    ["two people, the same words", "email", "people/tomas.md", "Email is tomas@example.com.", "people/greta.md", "Email is greta@example.com."],
    ["two projects", "budget", "projects/alpha/notes.md", "The budget is 9,000 pounds.", "projects/beta/notes.md", "The budget is 400 pounds."],
    ["two areas", "owner", "areas/finance.md", "Rina signs off invoices.", "areas/office.md", "Jude waters the plants."],
  ])("ignores a plain key in two files: %s", (_kind, key, pathA, a, pathB, b) => {
    expect(grade(a, b, { key, path: pathA, fileName: "one" }, { key, path: pathB, fileName: "two" })).toBeUndefined();
  });

  it("asks about a dotted key in two files, and lets the words decide for a plain one", () => {
    const [here, there] = [{ path: "areas/app.md" }, { path: "areas/launches.md" }];
    expect(grade("Launch in spring.", "We ship on 3 March.", { ...here, key: "app.launch" }, { ...there, key: "app.launch" })).toBe("check");
    expect(grade("The pillow costs 29 pounds.", "The pillow costs 35 pounds.", { ...here, key: "price" }, { ...there, key: "price" })).toBe("check");
  });

  it("does not compare very long lines, and stays fast on odd input", () => {
    const long = `The pillow costs 29 pounds. ${"word ".repeat(100)}`;
    expect(paired(long, "The pillow costs 35 pounds.")).toBe(false);
    const start = performance.now();
    for (const s of ["1".repeat(400), "£1,".repeat(130), "moved from ".repeat(36), "raised ".repeat(57), "9 am ".repeat(80)]) paired(s, `${s.slice(0, 390)}x`);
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

describe("findUpdates", () => {
  const pairs = (m: Map<string, RetrievalDoc[]>) => Object.fromEntries([...m].map(([id, ds]) => [id, ds.map((d) => d.id)]));

  it("makes every older value name the newest one, and the newest name them all, newest first", () => {
    const [a, b, c, other] = [
      doc("The pillow costs 29 pounds.", "2026-01-01"),
      doc("The pillow costs 31 pounds.", "2026-02-01"),
      doc("The pillow costs 35 pounds.", "2026-03-01"),
      doc("The blanket costs 60 pounds.", "2026-03-01"),
    ];
    const { sameKey, newer, older } = findUpdates([c!, a!, other!, b!]);
    expect(sameKey.size).toBe(0);
    expect([...newer].map(([id, d]) => [id, d.id]).sort()).toEqual([[a!.id, c!.id], [b!.id, c!.id]].sort());
    expect(pairs(older)).toEqual({ [c!.id]: [b!.id, a!.id] });
  });

  it("finds one key in one file even when the lines share no word or are long", () => {
    const key = "app.launch";
    const [a, b] = [doc(`Launch in spring. ${"More on this. ".repeat(40)}`, "2026-01-01", { key }), doc("We ship on 3 March.", "2026-02-01", { key })];
    expect([...findUpdates([a, b]).sameKey].map(([id, d]) => [id, d.id])).toEqual([[a.id, b.id]]);
  });

  it("leaves out history sections, file-level docs, same-day lines, and an inferred line against a stated one", () => {
    const old = "The pillow costs 29 pounds.";
    const next = "The pillow costs 35 pounds.";
    const count = (a: RetrievalDoc, b: RetrievalDoc): number => {
      const { sameKey, newer } = findUpdates([a, b]);
      return sameKey.size + newer.size;
    };
    for (const key of [undefined, "pillow.price"]) {
      expect(count(doc(old, "2026-01-01", { key, section: "History" }), doc(next, "2026-02-01", { key }))).toBe(0);
      expect(count(doc(old, "2026-01-01", { key, fileLevel: true }), doc(next, "2026-02-01", { key }))).toBe(0);
      expect(count(doc(old, "2026-02-01", { key }), doc(next, "2026-02-01", { key }))).toBe(0);
      expect(count(doc(old, "2026-01-01", { key }), doc(next, "2026-02-01", { key, tag: "inferred" }))).toBe(0);
      expect(count(doc(old, "2026-01-01", { key, tag: "inferred" }), doc(next, "2026-02-01", { key }))).toBe(1);
    }
  });

  it("names the newest line to compare with, and never one that is itself folded", () => {
    const [tom, sam, sam2] = [
      doc("The podcast host is Tom.", "2026-01-01", { key: undefined }),
      doc("The podcast host is Sam.", "2026-02-01", { key: "podcast.host" }),
      doc("Sam Reed hosts it now.", "2026-03-01", { key: "podcast.host" }),
    ];
    const { sameKey, newer, older } = findUpdates([tom!, sam!, sam2!]);
    expect([...sameKey].map(([id, d]) => [id, d.id])).toEqual([[sam!.id, sam2!.id]]);
    expect([...newer].map(([id, d]) => [id, d.id])).toEqual([[tom!.id, sam2!.id]]);
    expect(pairs(older)).toEqual({ [sam2!.id]: [tom!.id] });
  });
});
