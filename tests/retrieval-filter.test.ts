import { describe, expect, it } from "vitest";
import { buildCorpus, filterCorpus, isVisibleAt } from "../src/core/retrieval/index.ts";
import { MemoryError, type RetrievalDoc, type Snapshot } from "../src/core/types.ts";

const now = new Date("2026-12-09T10:00:00Z");

const LAUNCH = [
  "---",
  "name: snoozly",
  "description: Snoozly product notes.",
  "---",
  "- [stated] Snoozly launches on 3 March 2027. <!-- by:claude at:2026-11-02 id:L5c1e02aa key:snoozly.launch from:2026-11-02 until:2026-12-09 superseded_by:L0b7d93f1 -->",
  "- [stated] Snoozly launches on 14 April 2027. <!-- by:claude at:2026-12-09 id:L0b7d93f1 key:snoozly.launch from:2026-12-09 supersedes:L5c1e02aa -->",
  "- [stated] Old office closed. <!-- by:claude at:2026-01-01 superseded_by:L11111111 -->",
  "- [stated] Price rises to five pounds. <!-- by:claude at:2026-12-01 from:2027-01-01 -->",
  "- [stated] Spring promo runs. <!-- by:claude at:2026-03-01 until:2026-06-01 -->",
  "- [stated] Undated fact.",
].join("\n");

const snapshot: Snapshot = {
  head: "filter",
  files: [
    { path: "areas/snoozly.md", content: LAUNCH, version: "v1" },
    { path: "people/alex-example.md", content: "- [stated] Alex Example likes tea.", version: "v2" },
  ],
};
const corpus = buildCorpus(snapshot, now);

function visible(q: Parameters<typeof filterCorpus>[1]): string[] {
  return filterCorpus(corpus, q)
    .filter((d) => d.path === "areas/snoozly.md" && !d.fileLevel)
    .map((d) => d.text);
}

describe("filterCorpus temporal filter", () => {
  it("shows only lines current today by default", () => {
    expect(visible({ now })).toEqual(["Snoozly launches on 14 April 2027.", "Undated fact."]);
  });

  it("finds the old value when as_of is before its until", () => {
    expect(visible({ now, asOf: "2026-12-08" })).toEqual(["Snoozly launches on 3 March 2027.", "Undated fact."]);
  });

  it("treats until as exclusive", () => {
    expect(visible({ now, asOf: "2026-12-09" })).toContain("Snoozly launches on 14 April 2027.");
    expect(visible({ now, asOf: "2026-12-09" })).not.toContain("Snoozly launches on 3 March 2027.");
  });

  it("hides a line before its from date, even when written earlier", () => {
    expect(visible({ now })).not.toContain("Price rises to five pounds.");
    expect(visible({ now, asOf: "2027-01-01" })).toContain("Price rises to five pounds.");
  });

  it("shows a closed window only inside it", () => {
    expect(visible({ now, asOf: "2026-04-01" })).toContain("Spring promo runs.");
    expect(visible({ now, asOf: "2026-02-28" })).not.toContain("Spring promo runs.");
    expect(visible({ now, asOf: "2026-06-01" })).not.toContain("Spring promo runs.");
  });

  it("treats a superseded line with no until as ended", () => {
    expect(visible({ now, asOf: "2026-06-01" })).not.toContain("Old office closed.");
  });

  it("keeps everything with include_history", () => {
    expect(visible({ now, includeHistory: true })).toHaveLength(6);
    expect(filterCorpus(corpus, { now, includeHistory: true })).toBe(corpus);
  });

  it("always keeps file-level docs", () => {
    const files = filterCorpus(corpus, { now, asOf: "2000-01-01" }).filter((d) => d.fileLevel);
    expect(files.map((d) => d.path)).toEqual(["areas/snoozly.md", "people/alex-example.md"]);
  });

  it("isVisibleAt agrees with the filter", () => {
    const old = corpus.find((d) => d.lineId === "L5c1e02aa") as RetrievalDoc;
    expect(isVisibleAt(old, "2026-12-08")).toBe(true);
    expect(isVisibleAt(old, "2026-12-09")).toBe(false);
  });
});

describe("filterCorpus prefix and caching", () => {
  it("filters by path prefix, with or without history", () => {
    expect(new Set(filterCorpus(corpus, { now, prefix: "people/" }).map((d) => d.path))).toEqual(new Set(["people/alex-example.md"]));
    expect(filterCorpus(corpus, { now, prefix: "people/", includeHistory: true }).every((d) => d.path.startsWith("people/"))).toBe(true);
    expect(filterCorpus(corpus, { now, prefix: "topics/" })).toEqual([]);
  });

  it("returns the same array for the same filter, so the lexical index is reused", () => {
    const a = filterCorpus(corpus, { now, prefix: "areas/" });
    expect(filterCorpus(corpus, { now: new Date("2026-12-09T22:00:00Z"), prefix: "areas/" })).toBe(a);
    expect(filterCorpus(corpus, { now, prefix: "areas/", asOf: "2026-12-08" })).not.toBe(a);
  });

  it("remembers a few filters, not every date asked about", () => {
    const first = filterCorpus(corpus, { now, asOf: "2026-01-01" });
    for (const day of ["02", "03", "04"]) filterCorpus(corpus, { now, asOf: `2026-01-${day}` });
    expect(filterCorpus(corpus, { now, asOf: "2026-01-01" })).toBe(first);
    for (const day of ["05", "06", "07", "08"]) filterCorpus(corpus, { now, asOf: `2026-01-${day}` });
    expect(filterCorpus(corpus, { now, asOf: "2026-01-01" })).not.toBe(first);
  });

  it("rejects an as_of that is not a real date", () => {
    expect(() => filterCorpus(corpus, { now, asOf: "2026-02-30" })).toThrow(MemoryError);
    let err: unknown;
    try {
      filterCorpus(corpus, { now, asOf: "yesterday" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MemoryError);
    expect(err).toMatchObject({ code: "INVALID_FORMAT", hint: expect.stringMatching(/YYYY-MM-DD/) });
  });
});
