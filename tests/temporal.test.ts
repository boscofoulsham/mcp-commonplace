import { describe, expect, it } from "vitest";
import { parseMemoryFile } from "../src/core/format.ts";
import { currentByKey, isCurrentAt, isHistorical, isIsoDate, isLiveAt, isoDay } from "../src/core/temporal.ts";

describe("isIsoDate", () => {
  it.each([
    ["2026-12-09", true],
    ["2024-02-29", true],
    ["2026-02-29", false],
    ["2026-13-01", false],
    ["2026-1-01", false],
    ["yesterday", false],
  ])("%s is %s", (s, ok) => {
    expect(isIsoDate(s)).toBe(ok);
  });
});

describe("isoDay", () => {
  it("uses UTC", () => {
    expect(isoDay(new Date("2026-12-09T23:30:00Z"))).toBe("2026-12-09");
  });
});

describe("isCurrentAt", () => {
  it("starts at from, else at, else always", () => {
    expect(isCurrentAt({ from: "2026-05-01" }, "2026-04-30")).toBe(false);
    expect(isCurrentAt({ from: "2026-05-01" }, "2026-05-01")).toBe(true);
    expect(isCurrentAt({ at: "2026-05-01" }, "2026-04-30")).toBe(false);
    expect(isCurrentAt({ at: "2026-05-01", from: "2026-01-01" }, "2026-04-30")).toBe(true);
    expect(isCurrentAt({}, "1999-01-01")).toBe(true);
  });
  it("treats until as exclusive", () => {
    expect(isCurrentAt({ at: "2026-01-01", until: "2026-12-09" }, "2026-12-08")).toBe(true);
    expect(isCurrentAt({ at: "2026-01-01", until: "2026-12-09" }, "2026-12-09")).toBe(false);
  });
});

describe("isHistorical", () => {
  it("is true once replaced or expired", () => {
    expect(isHistorical({ supersededBy: "L1" }, "2026-01-01")).toBe(true);
    expect(isHistorical({ until: "2026-06-01" }, "2026-06-01")).toBe(true);
    expect(isHistorical({ until: "2026-06-01" }, "2026-05-31")).toBe(false);
    expect(isHistorical({}, "2026-05-31")).toBe(false);
  });
});

describe("currentByKey", () => {
  const file = parseMemoryFile(
    [
      "---",
      "name: x",
      "---",
      "- [stated] Launch in March. <!-- by:a at:2026-11-02 key:launch until:2026-12-09 superseded_by:L1 -->",
      "- [stated] Launch in April. <!-- by:a at:2026-12-09 key:launch from:2026-12-09 -->",
      "- [stated] Price 4.99. <!-- by:a at:2026-10-01 key:price -->",
      "- [stated] Price 5.99. <!-- by:b at:2026-11-01 key:price -->",
      "- [stated] No key here. <!-- by:a at:2026-10-01 -->",
    ].join("\n"),
  );
  it("returns the current lines per key and exposes conflicts", () => {
    const now = currentByKey(file.facts, "2026-12-10");
    expect(now.get("launch")?.map((f) => f.text)).toEqual(["Launch in April."]);
    expect(now.get("price")?.length).toBe(2);
    expect(now.size).toBe(2);
  });
  it("answers as of an earlier date", () => {
    const then = currentByKey(file.facts, "2026-11-15");
    expect(then.get("launch")?.map((f) => f.text)).toEqual(["Launch in March."]);
    expect(then.get("price")?.map((f) => f.text)).toEqual(["Price 4.99.", "Price 5.99."]);
  });
});

describe("isLiveAt", () => {
  it("ends a superseded line that has no until", () => {
    expect(isLiveAt({ at: "2026-01-01", supersededBy: "L1" }, "2026-06-01")).toBe(false);
    expect(isLiveAt({ at: "2026-01-01", supersededBy: "L1", until: "2026-07-01" }, "2026-06-01")).toBe(true);
    expect(isLiveAt({ at: "2026-01-01" }, "2026-06-01")).toBe(true);
  });
});
