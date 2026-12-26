// What a brief shows and how it is labelled: the cases of bench/brief-dev/problems.ts, and the two readers of a line
// they rest on (dates and contact details). Fictional data only.
import { describe, expect, it } from "vitest";
import { answer, CASES, PROBLEMS } from "../bench/brief-dev/problems.ts";
import { needsContacts, withoutContacts } from "../src/core/brief/contacts.ts";
import { leadTime, passedDate } from "../src/core/brief/dates.ts";

describe.each(Object.entries(PROBLEMS))("problem %s: %s", (n) => {
  it.each(CASES.filter((c) => c.problem === Number(n)).map((c) => [c.id, c] as const))("%s", async (_, c) => {
    const a = await answer(c);
    expect(c.checks.filter((k) => !k.ok(a)).map((k) => k.what)).toEqual([]);
    expect((await answer(c)).json).toBe(a.json);
  });
});

describe("the mark for a date that has passed", () => {
  const TODAY = "2026-12-26";

  it.each([
    ["Workshop on 12 September 2026.", "2026-08-02", "2026-09-12"],
    ["Workshop on Sept 12th.", "2026-08-02", "2026-09-12"],
    ["September 12, 2026: workshop.", "2026-08-02", "2026-09-12"],
    ["Meet on 2026-12-18 at 10:00.", "2026-12-01", "2026-12-18"],
    ["Course, 14 to 16 December.", "2026-12-01", "2026-12-16"],
    ["Away from 14 December to 16 December.", "2026-12-01", "2026-12-16"],
    ["Femi is away from 10 to 18 December 2026.", "2026-12-01", "2026-12-18"],
    ["Book it by mid December.", "2026-11-20", "2026-12-20"],
    ["Plan for September: paint.", "2026-07-15", "2026-09-30"],
    ["Ship in Q3 2026.", "2026-03-15", "2026-09-30"],
    ["Offer open until 20 December 2026.", "2026-12-04", "2026-12-20"],
    ["Two dates: 3 October 2026 and 9 November 2026.", "2026-09-01", "2026-11-09"],
    ["Party on 2 January.", "2025-12-20", "2026-01-02"],
  ])("is set for %s", (text, at, last) => expect(passedDate(text, at, TODAY)).toBe(last));

  it.each([
    ["one date is still ahead", "Kiln service on 11 December 2026, and again on 15 January 2027.", "2026-11-02"],
    ["the day is today", "Dinner on 26 December 2026.", "2026-12-01"],
    ["it was history when it was recorded", "The shop opened on 4 May 2019.", "2026-06-01"],
    ["it was recorded in the month it names", "The claim was filed in August 2026.", "2026-08-18"],
    ["it goes on after the day", "Yoga every Tuesday from 1 September 2026.", "2026-08-20"],
    ["it starts on the day", "All staff will use the new door from 1 June 2026.", "2026-05-01"],
    ["it holds after the day", "Call the bank after 12 December 2026.", "2026-12-01"],
    ["it comes back each year", "Birthday: 23 December.", "2026-12-05"],
    ["the day may be of next year", "Fair on 12 January.", "2026-11-12"],
    ["a second date cannot be read", "Fair on 5 December 2026, or 3/4 if it rains.", "2026-11-12"],
    ["a later year is named", "The 2027 budget is due on 5 December 2026.", "2026-11-12"],
    ["a name is not a month", "Ask for April before you book.", "2026-02-12"],
    ["may is a verb", "It may rain on the 12 guests.", "2026-02-12"],
    ["there is no such day", "Fair on 31 November 2026.", "2026-10-12"],
    ["nobody knows when it was recorded", "Workshop on 12 September 2026.", null],
  ])("is not set when %s", (_, text, at) => expect(passedDate(text, at, TODAY)).toBeNull());
});

it.each([
  ["2026-12-26 09:05 Started.", "2026-12-26", "09:05"],
  ["2026-12-26: started.", "2026-12-26", ""],
  ["9 Dec 2026 8:15: called.", "2026-12-09", "08:15"],
  ["As of 5 December 2026: live.", "2026-12-05", ""],
  ["Late Nov 2026: unsure.", "2026-11-01", ""],
  ["Change 12 went live at 2026-12-26T09:05:11Z.", "2026-12-26", "09:05"],
])("reads when a log line was written: %s", (text, day, time) => expect(leadTime(text)).toEqual({ day, time }));

it.each(["The fair is on 2026-12-26.", "Order 12 bags.", "31 Nov 2026: no such day."])("finds no time of writing in: %s", (text) => expect(leadTime(text)).toBeNull());

describe("contact details", () => {
  it.each(["+44 7700 900417", "07700 900832", "01584 496 0142", "(212) 555-0142", "+49 1555 0112233", "tess@pots.example", "a.b+c@mail.pots.example"])("finds %s", (c) => {
    expect(withoutContacts(`Reach her on ${c}, mornings only.`)).toMatch(/^Reach her on \((?:phone number|email address) not shown\), mornings only\.$/);
  });

  it.each(["Account 555-010-4477 is live.", "On 2026-12-26 at 09:05.", "Since 01-12-2026.", "It costs £1,250,000.", "Order 10000234567 is late.", "Follow @potsbytess.", "Version 0.12.3"])("leaves alone: %s", (text) => {
    expect(withoutContacts(text)).toBeNull();
  });

  it("shows them when the task is about reaching someone", () => {
    for (const t of ["Phone the plumber", "Reply to Otto", "email Lars", "Send the invoice", "Ruf an: Telefon von Otto"]) expect(needsContacts(t), t).toBe(true);
    for (const t of ["Plan my week", "Fix the checkout", "What is the rent?"]) expect(needsContacts(t), t).toBe(false);
  });
});
