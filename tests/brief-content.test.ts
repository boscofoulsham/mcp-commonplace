// What a brief shows and how it is labelled: the cases of bench/brief-dev/problems.ts, and the
// reader of the day a log line starts with. Fictional data only.
import { describe, expect, it } from "vitest";
import { answer, CASES, PROBLEMS } from "../bench/brief-dev/problems.ts";
import { leadTime } from "../src/core/brief/log-time.ts";

describe.each(Object.entries(PROBLEMS))("problem %s: %s", (n) => {
  it.each(CASES.filter((c) => c.problem === Number(n)).map((c) => [c.id, c] as const))("%s", async (_, c) => {
    const a = await answer(c);
    expect(c.checks.filter((k) => !k.ok(a)).map((k) => k.what)).toEqual([]);
    expect((await answer(c)).json).toBe(a.json);
  });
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
