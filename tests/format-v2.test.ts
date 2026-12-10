import { describe, expect, it } from "vitest";
import {
  computeLineId,
  formatFactLine,
  normaliseKey,
  normaliseNewFactLine,
  parseFactLine,
  parseMemoryFile,
} from "../src/core/format.ts";

describe("computeLineId", () => {
  it("is L plus 8 hex characters and deterministic", () => {
    const id = computeLineId("Snoozly launches on 3 March 2027.", "2026-11-02");
    expect(id).toMatch(/^L[0-9a-f]{8}$/);
    expect(computeLineId("Snoozly launches on 3 March 2027.", "2026-11-02")).toBe(id);
  });
  it("ignores case and spacing in the text but not the date", () => {
    const a = computeLineId("Alex  prefers TEA", "2026-01-01");
    expect(computeLineId("alex prefers tea", "2026-01-01")).toBe(a);
    expect(computeLineId("alex prefers tea", "2026-01-02")).not.toBe(a);
    expect(computeLineId("alex prefers coffee", "2026-01-01")).not.toBe(a);
  });
  it("works without a date", () => {
    expect(computeLineId("plain line")).toMatch(/^L[0-9a-f]{8}$/);
  });
});

describe("parseFactLine v2 metadata", () => {
  it("parses every v2 field in any order", () => {
    const f = parseFactLine(
      "- [stated] Launch is 14 April 2027. <!-- supersedes:L5c1e02aa from:2026-12-09 key:snoozly.launch-date at:2026-12-09 by:claude -->",
      7,
    );
    expect(f).toMatchObject({
      text: "Launch is 14 April 2027.",
      tag: "stated",
      by: "claude",
      at: "2026-12-09",
      key: "snoozly.launch-date",
      from: "2026-12-09",
      supersedes: "L5c1e02aa",
      line: 7,
    });
    expect(f?.id).toBe(computeLineId("Launch is 14 April 2027.", "2026-12-09"));
  });
  it("keeps the id when until and superseded_by are added", () => {
    const before = parseFactLine("- [stated] Launch is March. <!-- by:a at:2026-11-02 key:k -->", 1);
    const after = parseFactLine("- [stated] Launch is March. <!-- by:a at:2026-11-02 key:k until:2026-12-09 superseded_by:L0b7d93f1 -->", 1);
    expect(after?.id).toBe(before?.id);
    expect(after).toMatchObject({ until: "2026-12-09", supersededBy: "L0b7d93f1" });
  });
  it("lets an explicit id win, including a numbered suffix", () => {
    expect(parseFactLine("- [stated] x <!-- at:2026-01-01 id:Labc12345 -->", 1)?.id).toBe("Labc12345");
    expect(parseFactLine("- [stated] x <!-- supersedes:Labc12345-2 -->", 1)?.supersedes).toBe("Labc12345-2");
  });
  it("treats a key-only comment as metadata", () => {
    const f = parseFactLine("[stated] Price is 4.99 pounds <!-- key:sleep-coach.price -->", 1);
    expect(f).toMatchObject({ text: "Price is 4.99 pounds", key: "sleep-coach.price" });
  });
  it("ignores malformed values", () => {
    const f = parseFactLine("- [stated] x <!-- by:a until:2026-13 key:-bad supersedes:nope -->", 1);
    expect(f?.until).toBeUndefined();
    expect(f?.key).toBeUndefined();
    expect(f?.supersedes).toBeUndefined();
    expect(f?.by).toBe("a");
  });
  it("leaves v1 lines exactly as before apart from the id", () => {
    const f = parseFactLine("- [stated] a <!-- by:grok at:2026-12-05 -->", 3);
    expect(f).toEqual({ line: 3, raw: "- [stated] a <!-- by:grok at:2026-12-05 -->", text: "a", tag: "stated", by: "grok", at: "2026-12-05", id: computeLineId("a", "2026-12-05") });
  });
});

describe("parseMemoryFile ids", () => {
  it("suffixes the base id, so a repeated suffixed id stays inside the id grammar", () => {
    const ids = parseMemoryFile("- [stated] One. <!-- id:L0000aaaa-2 -->\n- [stated] Two. <!-- id:L0000aaaa-2 -->\n").facts.map((f) => f.id);
    expect(ids).toEqual(["L0000aaaa-2", "L0000aaaa-3"]);
  });

  it("never gives two lines the same id, even when a claimed id collides with a suffixed one", () => {
    const body = [
      "- [stated] Office is in Leeds. <!-- by:a at:2026-11-02 -->",
      `- [stated] Team is five people. <!-- by:a at:2026-11-02 id:${computeLineId("Office is in Leeds.", "2026-11-02")}-2 -->`,
      `- [stated] The old office was in York. <!-- by:a at:2026-01-01 until:2026-06-01 id:${computeLineId("Office is in Leeds.", "2026-11-02")} -->`,
    ].join("\n");
    const ids = parseMemoryFile(`${body}\n`).facts.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[2]).toBe(`${computeLineId("Office is in Leeds.", "2026-11-02")}-3`);
  });

  it("makes repeated ids unique within a file", () => {
    const p = parseMemoryFile("---\nname: x\n---\n- [stated] same\n- [stated] same\n- [stated] same\n");
    const base = computeLineId("same");
    expect(p.facts.map((f) => f.id)).toEqual([base, `${base}-2`, `${base}-3`]);
  });
});

describe("formatFactLine v2", () => {
  it("is byte-identical to v1 without v2 fields", () => {
    expect(formatFactLine("x", "stated", { by: "c", at: "2026-12-05" })).toBe("- [stated] x <!-- by:c at:2026-12-05 -->");
  });
  it("writes v2 fields in canonical order", () => {
    expect(
      formatFactLine("x", "observed", { superseded_by: "L2", until: "2026-12-09", key: "k", by: "c", at: "2026-12-01", from: "2026-12-01" }),
    ).toBe("- [observed] x <!-- by:c at:2026-12-01 key:k from:2026-12-01 until:2026-12-09 superseded_by:L2 -->");
  });
});

describe("normaliseNewFactLine keeps temporal metadata", () => {
  it("carries key and from through", () => {
    const out = normaliseNewFactLine("[stated] Launch is April <!-- key:snoozly.launch-date from:2026-12-09 -->", { by: "c", at: "2026-12-09" });
    expect(out).toBe("- [stated] Launch is April <!-- by:c at:2026-12-09 key:snoozly.launch-date from:2026-12-09 -->");
  });
});

describe("strict parsing of metadata values", () => {
  const file = (comment: string) => `---\nname: x\ndescription: d\n---\n- [stated] Snoozly has a dark mode. <!-- ${comment} -->\n`;
  it.each(["superseded_by:Lx-2-3", "id:Labcd1234-10000", "id:LABCD", "from:2099-02-30", "at:2026-12-015", "until:"])(
    "refuses %s when strict and reads the file when not",
    (comment) => {
      expect(() => parseMemoryFile(file(comment), { strict: true })).toThrow(/^Line 5: /);
      expect(parseMemoryFile(file(comment)).facts).toHaveLength(1);
    },
  );
  it("accepts every well-formed field", () => {
    const comment = "by:a at:2024-02-29 id:Labcd1234-9999 key:k from:2024-02-29 until:2025-01-01 supersedes:Labcd superseded_by:L0123456789abcdef";
    expect(parseMemoryFile(file(comment), { strict: true }).facts[0]).toMatchObject({ id: "Labcd1234-9999", supersedes: "Labcd", supersededBy: "L0123456789abcdef" });
  });
  it("leaves comments without those fields alone", () => {
    expect(parseMemoryFile(file("by:a note at the end"), { strict: true }).facts[0]?.by).toBe("a");
    expect(parseMemoryFile(file("see the wiki"), { strict: true }).facts[0]?.text).toBe("Snoozly has a dark mode. <!-- see the wiki -->");
  });
});

describe("normaliseKey", () => {
  it.each([
    ["Snoozly Launch Date", "snoozly-launch-date"],
    ["snoozly.launch-date", "snoozly.launch-date"],
    ["  --x--  ", "x"],
    ["!!!", null],
  ])("%j gives %j", (raw, want) => {
    expect(normaliseKey(raw)).toBe(want);
  });
});
