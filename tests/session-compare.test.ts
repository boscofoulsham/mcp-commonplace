// Which stored lines are candidates for a new fact, and which have nothing to do with it. All names are invented.
// None of these results closes a line; session-tools.test.ts checks that.
import { describe, expect, it } from "vitest";
import { compareStatements, keyConflict } from "../src/core/session/compare.ts";
import { compareValues, readStatement, type Entity } from "../src/core/session/statement.ts";

const entities = new Map<string, Entity[]>([
  ["snoozly", [{ id: "@areas/snoozly", words: ["snoozly"] }]],
  ["priya", [{ id: "@people/priya-example", words: ["priya", "example"] }, { id: "@people/priya-example", words: ["priya"], loose: true }]],
]);
const read = (t: string) => readStatement(t, entities);
const rel = (fresh: string, stored: string) => compareStatements(read(fresh), read(stored)).kind;

// [new fact, stored line]
const UPDATE: Array<[string, string]> = [
  ["Snoozly launches on 14 April 2027.", "Snoozly launches on 3 March 2027."],
  ["Snoozly now costs 5 pounds a month.", "Snoozly costs £4 a month."],
  ["Snoozly costs £6 per month.", "Snoozly costs 5 pounds a month."],
  ["Snoozly's launch moved from 3 March 2027 to 14 April 2027.", "Snoozly launches on 3 March 2027."],
  ["Snoozly has 55 beta testers.", "Snoozly has 40 beta testers."],
  ["The support inbox closes at 6pm.", "The support inbox closes at 5pm."],
  ["Snoozly's churn is 4%.", "Snoozly's churn is 5 percent."],
];

const SAME: Array<[string, string]> = [
  ["Snoozly launches on 3 March 2027", "Snoozly launches on 3rd March 2027."],
  ["Snoozly currently costs 4 pounds per month.", "Snoozly costs £4 a month."],
  ["Priya Example prefers morning meetings.", "Priya Example prefers meetings in the morning."],
  ["The user organises files by colour.", "User organizes files by color."],
  ["Priya Example leads support.", "Priya Example leads support at Snoozly in Leeds."],
  ["Snoozly launches in March 2027.", "Snoozly launches in March 2027."],
];

const RICHER: Array<[string, string]> = [
  ["Priya Example leads support at Snoozly in Leeds.", "Priya Example leads support."],
  ["Snoozly launches on 3 March 2027.", "Snoozly launches on 3 March."],
  ["Priya Example leads support, based in York.", "Priya Example leads support."],
  ["Snoozly costs 4 pounds a month.", "Snoozly costs 4 pounds."],
  ["Snoozly supports iOS and Android.", "Snoozly supports iOS."],
];

const ASK: Array<[string, string]> = [
  ["Priya Example works at Globex.", "Priya Example works at Acme."],
  ["Snoozly's price is £5 a month.", "Snoozly costs £4 a month."],
  ["Snoozly goes live on 14 April 2027.", "Snoozly launches on 3 March 2027."],
  ["Snoozly might launch on 14 April 2027.", "Snoozly launches on 3 March 2027."],
  ["Snoozly costs $5 a month.", "Snoozly costs £4 a month."],
  ["Snoozly costs 40 pounds a year.", "Snoozly costs 4 pounds a month."],
  ["Priya Example no longer leads support.", "Priya Example leads support."],
  ["Priya Example was head of support.", "Priya Example is head of support."],
  ["Snoozly uses Adyen for payments.", "Snoozly uses Stripe for payments."],
  ["The user prefers dark mode.", "The user prefers light mode."],
  ["Sam Okoro is head of support.", "Priya Example is head of support."],
  ["Snoozly launched on 14 April 2027.", "Snoozly launches on 3 March 2027."],
  ["Snoozly costs 4 pounds a month for students.", "Snoozly costs 4 pounds a month."],
  // The changed part is the last one.
  ["Snoozly's database is MySQL.", "Snoozly's database is Postgres."],
  ["Snoozly's database is MySQL 8.", "Snoozly's database is Postgres 15."],
  ["The Snoozly database is MySQL.", "The Snoozly database is Postgres."],
  ["Snoozly's brand colour is green.", "Snoozly's brand colour is blue."],
  ["Snoozly's deployment target is Fly.", "Snoozly's deployment target is AWS."],
  ["Snoozly's release branch is stable.", "Snoozly's release branch is main."],
  ["Snoozly's main competitor is a new firm called Dreamwell.", "Snoozly's main competitor is Tideglow."],
  ["Snoozly's opening hours are nine to five.", "Snoozly's opening hours are flexible."],
  ["Snoozly's CEO is a former banker called Lee Marsh.", "Snoozly's CEO is Dana Wray."],
  ["The Snoozly API is rate limited.", "The Snoozly API is open to all."],
  ["The user's phone is an iPhone.", "The user's phone is a Pixel."],
  ["The user prefers spaces.", "The user prefers tabs."],
  // One job, two holders, also when both lines name the company.
  ["Dana Wray is head of support at Snoozly.", "Priya Example is head of support at Snoozly."],
  ["Dana Wray is the head of support at Snoozly.", "Priya Example is the head of support at Snoozly."],
  ["Dana Wray leads support at Snoozly.", "Priya Example leads support at Snoozly."],
  ["Snoozly's head of support is Dana Wray.", "Priya Example is head of support at Snoozly."],
];

const NONE: Array<[string, string]> = [
  ["Sam Okoro likes tea.", "Priya Example likes tea."],
  ["Priya Example speaks Welsh.", "Priya Example leads support."],
  ["Snoozly has 12 retail partners.", "Snoozly has 40 beta testers."],
  ["Snoozly's office is in Leeds.", "Snoozly launches on 3 March 2027."],
  ["The user likes coffee.", "The user likes tea."],
  ["Dana Wray is Welsh.", "Dana Wray is a designer."],
  ["Snoozly is profitable.", "Snoozly is a sleep app."],
  ["Snoozly's party is in Leeds.", "Snoozly's party is on 3 March 2027."],
  ["The user prefers British English.", "The user prefers morning meetings."],
  ["Dana Wray leads design at Snoozly.", "Priya Example leads support at Snoozly."],
  ["Dana Wray works at Snoozly.", "Priya Example works at Snoozly."],
];

/** Pairs that share almost everything and are neither a repeat nor the same with detail. */
const NEAR_MISS: Array<[string, string]> = [
  ["Priya Example reports to Sam Okoro.", "Sam Okoro reports to Priya Example."],
  ["Snoozly charges 9 pounds for the family plan.", "Snoozly charges 4 pounds for the basic plan."],
  ["Snoozly raised £2m in 2026.", "Snoozly raised £1m in 2024."],
  ["Snoozly raised £2m.", "Snoozly raised £1m."],
  ["Priya Example has a call with Globex on 5 March.", "Priya Example has a call with Globex on 3 March."],
  ["The Globex meeting is on 5 March.", "The Globex meeting is on 3 March."],
  ["Room 4 is the quiet room.", "Room 3 is the quiet room."],
  ["The April invoice is 500 pounds.", "The March invoice is 400 pounds."],
  ["Phase 2 starts on 1 June 2027.", "Phase 1 starts on 1 March 2027."],
  ["Snoozly's iOS app launches on 14 April 2027.", "Snoozly's Android app launches on 3 March 2027."],
  ["Snoozly's launch party is on 5 April 2027.", "Snoozly's launch is on 3 March 2027."],
  ["Sam Okoro's birthday is 5 March.", "Sam Patel's birthday is 3 March."],
  ["Snoozly does not launch on 14 April 2027.", "Snoozly launches on 3 March 2027."],
  ["Snoozly plans to charge 6 pounds a month.", "Snoozly charges 4 pounds a month."],
  ["Snoozly will cost 6 pounds a month from 1 January 2028.", "Snoozly costs 4 pounds a month."],
  ["If Globex signs, Snoozly costs 3 pounds a month.", "Snoozly costs 4 pounds a month."],
  ["Snoozly closes at 6pm on Fridays.", "Snoozly closes at 5pm on Mondays."],
  ["Snoozly has 3 people in Leeds.", "Snoozly has 5 people in Bristol."],
  ["Snoozly opens at 9am.", "Snoozly closes at 5pm."],
  ["In 2026 Snoozly's budget is £5,000.", "In 2025 Snoozly's budget is £4,000."],
  ["Priya costs 500 pounds a day.", "Priya Example costs 400 pounds a day."],
  ["Snoozly's launch party moved from 3 March 2027 to 5 April 2027.", "Snoozly launches on 3 March 2027."],
  ["The React version is v19.", "The React version is v18."],
  ["Globex says Snoozly costs 5 pounds a month.", "Snoozly costs 4 pounds a month."],
  ["Dana Wray works on Tuesdays.", "Dana Wray works on Mondays."],
  ["Order 1042 costs 50 pounds.", "Order 1041 costs 40 pounds."],
  ["The Bristol office opens at 8am.", "The Leeds office opens at 9am."],
  ["The office opens at 8am on Saturdays.", "The office opens at 9am."],
  ["The API timeout is 30 seconds in staging.", "The API timeout is 10 seconds in production."],
  ["The minimum order is 50 units.", "The maximum order is 500 units."],
  ["Snoozly's target for 2027 is 10,000 users.", "Snoozly's target for 2026 is 5,000 users."],
  ["Snoozly aims for 10,000 users.", "Snoozly has 5,000 users."],
  ["Dana Wray is on holiday from 3 to 10 May.", "Dana Wray is on holiday from 1 to 8 April."],
  ["Snoozly Ltd was founded in 2024.", "Snoozly Ltd was founded in 2023."],
  ["Snoozly's ad budget is £4,000 a month.", "Snoozly's ad budget is £3,000 a week."],
  ["Snoozly takes 3 days to ship to Spain.", "Snoozly takes 2 days to ship to France."],
];

/** Lines that read alike and must never be taken for the same fact. */
const NEVER_SAME: Array<[string, string]> = [
  ["Priya Example reports to Sam Okoro.", "Sam Okoro reports to Priya Example."],
  ["Priya Example moved from Leeds.", "Priya Example moved to Leeds."],
  ["Priya Example was head of support.", "Priya Example is head of support."],
  ["Dana Wray prefers calls to email.", "Dana Wray prefers email to calls."],
  ["Dana Wray trains coaches.", "Dana Wray coaches trains."],
  ["Sam Okoro likes tea.", "Sam Okoro's sister likes tea."],
  ["Snoozly rose from 4 to 5 pounds.", "Snoozly rose from 5 to 4 pounds."],
  ["Priya Example does not eat fish.", "Priya Example does eat fish."],
  ["Snoozly costs 4 pounds a month.", "Snoozly costs 4 pounds a month for students."],
  ["Snoozly may support Android.", "Snoozly does support Android."],
];

describe("compareStatements", () => {
  it.each(UPDATE)("another value: %s <- %s", (a, b) => expect(rel(a, b)).toBe("ask"));
  it.each(SAME)("same: %s <- %s", (a, b) => expect(rel(a, b)).toBe("same"));
  it.each(RICHER)("richer: %s <- %s", (a, b) => expect(rel(a, b)).toBe("richer"));
  it.each(ASK)("ask: %s <- %s", (a, b) => expect(rel(a, b)).toBe("ask"));
  it.each(NONE)("none: %s <- %s", (a, b) => expect(rel(a, b)).toBe("none"));
  it.each(NEAR_MISS)("not taken for a repeat: %s <- %s", (a, b) => {
    expect(["same", "richer"]).not.toContain(rel(a, b));
    expect(["same", "richer"]).not.toContain(rel(b, a));
  });
  it.each(NEVER_SAME)("never the same: %s <- %s", (a, b) => expect(rel(a, b)).not.toBe("same"));
});

describe("values", () => {
  const value = (t: string) => read(t).items.find((i) => i.value)!.value!;
  it("reads the same value in different notations", () => {
    for (const [a, b] of [
      ["£4,000", "4k pounds"],
      ["3 March 2027", "2027-03-03"],
      ["March 3, 2027", "3rd of March 2027"],
      ["5pm", "17:00"],
      ["20%", "20 per cent"],
      ["five", "5"],
    ] as const) {
      expect(compareValues(value(`It is ${a}`), value(`It is ${b}`)), `${a} and ${b}`).toBe("equal");
    }
  });
  it("tells a missing part from a different one", () => {
    expect(compareValues(value("On 3 March"), value("On 3 March 2027"))).toBe("less");
    expect(compareValues(value("On 3 March 2026"), value("On 3 March 2027"))).toBe("different");
  });
});

describe("keyConflict", () => {
  const check = (a: string, b: string) => keyConflict(read(a), read(b));
  it.each([
    ["Snoozly goes live on 14 April 2027.", "Snoozly launches on 3 March 2027."],
    ["Snoozly's price is now 5 pounds a month.", "Snoozly costs £4 per month."],
    ["Snoozly's launch moved from 3 March 2027 to 14 April 2027.", "Snoozly launches on 3 March 2027."],
    ["Priya Example is head of product.", "Priya Example is COO."],
    ["Priya Example joined Acme.", "Priya Example works at Globex."],
  ])("trusts the key: %s <- %s", (a, b) => expect(check(a, b)).toBeNull());
  it.each([
    ["Snoozly costs 40 pounds a year.", "Snoozly costs 4 pounds a month."],
    ["Snoozly costs $5 a month.", "Snoozly costs £4 a month."],
    ["Snoozly does not cost 5 pounds a month.", "Snoozly costs 4 pounds a month."],
    ["Snoozly cost 3 pounds a month in 2024.", "Snoozly costs 4 pounds a month."],
    ["Snoozly was 3 pounds a month.", "Snoozly is 4 pounds a month."],
    ["Snoozly might launch on 14 April 2027.", "Snoozly launches on 3 March 2027."],
    ["Snoozly's launch budget is £5,000.", "Snoozly launches on 3 March 2027."],
    ["Snoozly launches in spring.", "Snoozly launches after the audit."],
    ["Globex costs 5 pounds.", "Snoozly costs 4 pounds."],
  ])("asks although the key is the same: %s <- %s", (a, b) => expect(check(a, b)).not.toBeNull());
});
