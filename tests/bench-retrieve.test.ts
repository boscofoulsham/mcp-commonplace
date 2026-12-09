import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { formatResults, parseRetrieveArgs } from "../bench/retrieve.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(REPO, "tests", "fixtures", "bench");

describe("retrieve.ts contract", () => {
  it("formats exactly {results:[{id}]}", () => {
    expect(formatResults(["a.md#L1", "b.md#file"])).toBe('{"results":[{"id":"a.md#L1"},{"id":"b.md#file"}]}');
    expect(formatResults([])).toBe('{"results":[]}');
  });

  it("parses options with defaults and rejects bad ones by name", () => {
    expect(parseRetrieveArgs(["--query", "q"])).toMatchObject({ system: "hybrid", query: "q", k: 10 });
    expect(parseRetrieveArgs(["--system", "bm25", "--query", "q", "--as-of", "2026-12-01", "--k", "3"])).toMatchObject({
      system: "bm25",
      asOf: "2026-12-01",
      k: 3,
    });
    expect(() => parseRetrieveArgs([])).toThrow(/--query is required/);
    expect(() => parseRetrieveArgs(["--query", "q", "--system", "nope"])).toThrow(/unknown system/);
    expect(() => parseRetrieveArgs(["--query", "q", "--as-of", "2026-13-40"])).toThrow(/--as-of/);
    expect(() => parseRetrieveArgs(["--query", "q", "--k", "0"])).toThrow(/--k/);
    expect(() => parseRetrieveArgs(["--query", "q", "--k", "2.5"])).toThrow(/--k/);
  });

  it("prints exactly one JSON line on stdout when run as a command", () => {
    const out = execFileSync(
      process.execPath,
      [join(REPO, "bench", "retrieve.ts"), "--system", "bm25", "--query", "press embargo", "--k", "3", "--root", FIXTURE],
      { cwd: REPO, encoding: "utf8" },
    );
    expect(out.endsWith("\n")).toBe(true);
    expect(out.trimEnd().includes("\n")).toBe(false);
    const parsed = JSON.parse(out) as { results: { id: string }[] };
    expect(Object.keys(parsed)).toEqual(["results"]);
    expect(parsed.results.length).toBeGreaterThan(0);
    expect(parsed.results.length).toBeLessThanOrEqual(3);
    for (const r of parsed.results) expect(Object.keys(r)).toEqual(["id"]);
    expect(parsed.results[0]?.id).toMatch(/^topics\/launch\.md#L[0-9a-f]{8}$/);
  });

  it("exits non-zero with a message on stderr and nothing on stdout for a bad option", () => {
    const r = spawnSync(process.execPath, [join(REPO, "bench", "retrieve.ts"), "--query", "q", "--k", "0"], { cwd: REPO, encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/--k/);
  });
});

describe("bench commands fail loudly", () => {
  it("run.ts rejects an unknown suite before doing any work", () => {
    const r = spawnSync(process.execPath, [join(REPO, "bench", "run.ts"), "--suite", "nope"], { cwd: REPO, encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--suite must be/);
  });

  it("markscheme-case.ts exits 2, not 0, for a check id that does not exist", () => {
    const r = spawnSync(process.execPath, [join(REPO, "bench", "markscheme-case.ts")], {
      cwd: REPO,
      encoding: "utf8",
      env: { ...process.env, MARKSCHEME_INPUT: "no-such-check" },
    });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/no check called "no-such-check"/);
  });
});
