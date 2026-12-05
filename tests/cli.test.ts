import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, type CliIo } from "../src/cli/main.ts";

const stdioMock = vi.hoisted(() => ({ runStdio: vi.fn(async (_opts: unknown) => {}) }));
vi.mock("../src/cli/stdio.ts", () => stdioMock);
const wiring = vi.hoisted(() => ({
  stores: [] as unknown[],
  connect: vi.fn(async (_t: unknown) => {}),
  getContext: undefined as undefined | (() => unknown),
  buildArgs: [] as unknown[],
}));
vi.mock("../src/store/github.ts", () => ({
  GitHubStore: class {
    opts: unknown;
    constructor(opts: unknown) {
      this.opts = opts;
      wiring.stores.push(opts);
    }
  },
}));
vi.mock("../src/mcp/register.ts", () => ({
  buildServer: (getContext: () => unknown, opts: unknown) => {
    wiring.getContext = getContext;
    wiring.buildArgs.push(opts);
    return { connect: wiring.connect };
  },
}));
vi.mock("@modelcontextprotocol/server/stdio", () => ({ StdioServerTransport: class {} }));

const EXPORT = fileURLToPath(new URL("./fixtures/claude-export", import.meta.url));
const REPO = fileURLToPath(new URL("./fixtures/memory-repo", import.meta.url));

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "commonplace-cli-"));
  stdioMock.runStdio.mockClear();
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function makeIo(env: Record<string, string> = {}, platform = "linux") {
  const o: string[] = [];
  const e: string[] = [];
  const copied: string[] = [];
  const io: CliIo = {
    out: (t) => void o.push(t),
    err: (t) => void e.push(t),
    env,
    platform,
    now: () => new Date("2026-12-05T10:00:00Z"),
    copy: async (t) => void copied.push(t),
  };
  return { io, out: () => o.join(""), err: () => e.join(""), copied };
}

describe("cli basics", () => {
  it("prints help and version", async () => {
    const a = makeIo();
    expect(await main(["--help"], a.io)).toBe(0);
    expect(a.out()).toContain("mcp-commonplace import");
    const b = makeIo();
    expect(await main(["--version"], b.io)).toBe(0);
    expect(b.out().trim()).toMatch(/^\d+\.\d+\.\d+/);
    const c = makeIo();
    expect(await main(["brief", "--help"], c.io)).toBe(0);
  });

  it("exits 2 with no command or an unknown one", async () => {
    const a = makeIo();
    expect(await main([], a.io)).toBe(2);
    const b = makeIo();
    expect(await main(["frobnicate"], b.io)).toBe(2);
    expect(b.err()).toContain('unknown command "frobnicate"');
  });
});

describe("import command", () => {
  it("needs a folder and --out", async () => {
    const a = makeIo();
    expect(await main(["import"], a.io)).toBe(2);
    const b = makeIo();
    expect(await main(["import", EXPORT], b.io)).toBe(2);
    expect(b.err()).toContain("--out");
    const c = makeIo();
    expect(await main(["import", EXPORT, "--out", tmp, "--bogus"], c.io)).toBe(2);
  });

  it("prints the report to stdout, or to --report", async () => {
    const a = makeIo();
    expect(await main(["import", EXPORT, "--out", join(tmp, "a"), "--dry-run"], a.io)).toBe(0);
    expect(a.out()).toContain("# Import report (dry run");
    expect(await readdir(tmp)).toEqual([]);

    const b = makeIo();
    const reportFile = join(tmp, "report.md");
    expect(await main(["import", EXPORT, "--out", join(tmp, "b"), "--report", reportFile, "--client", "claude-export"], b.io)).toBe(0);
    expect(b.out()).toBe("");
    expect(await readFile(reportFile, "utf8")).toContain("Files mapped: 14");
    expect(await readFile(join(tmp, "b", "profile.md"), "utf8")).toContain("by:claude-export");
  });

  it("exits 1 when the export folder is missing", async () => {
    const a = makeIo();
    expect(await main(["import", join(tmp, "missing"), "--out", tmp], a.io)).toBe(1);
    expect(a.err()).toContain("not found");
  });
});

describe("brief command", () => {
  it("needs exactly one of --dir or --repo", async () => {
    const a = makeIo();
    expect(await main(["brief"], a.io)).toBe(2);
    const b = makeIo();
    expect(await main(["brief", "--dir", REPO, "--repo", "o/r"], b.io)).toBe(2);
  });

  it("validates --max-chars and --repo", async () => {
    const a = makeIo();
    expect(await main(["brief", "--dir", REPO, "--max-chars", "abc"], a.io)).toBe(2);
    const b = makeIo({ MEMORY_GITHUB_TOKEN: "t" });
    expect(await main(["brief", "--repo", "nonsense"], b.io)).toBe(2);
    const c = makeIo();
    expect(await main(["brief", "--repo", "o/r"], c.io)).toBe(2);
    expect(c.err()).toContain("MEMORY_GITHUB_TOKEN");
  });

  it("prints a brief from a directory and respects --max-chars", async () => {
    const a = makeIo();
    expect(await main(["brief", "--dir", REPO, "--max-chars", "300"], a.io)).toBe(0);
    expect(a.out().startsWith("About me (from my memory, updated 2026-12-05):")).toBe(true);
    expect(a.out().trimEnd().length).toBeLessThanOrEqual(300);
  });

  it("--copy pipes to the clipboard on macOS and prints a note elsewhere", async () => {
    const mac = makeIo({}, "darwin");
    expect(await main(["brief", "--dir", REPO, "--copy"], mac.io)).toBe(0);
    expect(mac.copied).toHaveLength(1);
    expect(mac.copied[0]).toContain("About me");
    const linux = makeIo({}, "linux");
    expect(await main(["brief", "--dir", REPO, "--copy"], linux.io)).toBe(0);
    expect(linux.copied).toHaveLength(0);
    expect(linux.err()).toContain("only works on macOS");
  });
});

describe("stdio command", () => {
  it("needs --repo and a token", async () => {
    const a = makeIo({ MEMORY_GITHUB_TOKEN: "secret-token" });
    expect(await main(["stdio"], a.io)).toBe(2);
    const b = makeIo();
    expect(await main(["stdio", "--repo", "o/r"], b.io)).toBe(2);
    expect(stdioMock.runStdio).not.toHaveBeenCalled();
  });

  it("passes options through and never prints the token", async () => {
    const a = makeIo({ MEMORY_GITHUB_TOKEN: "secret-token" });
    expect(await main(["stdio", "--repo", "o/r", "--branch", "dev", "--client", "me"], a.io)).toBe(0);
    expect(stdioMock.runStdio).toHaveBeenCalledWith(expect.objectContaining({ token: "secret-token", repo: "o/r", branch: "dev", client: "me" }));
    expect(a.out() + a.err()).not.toContain("secret-token");
  });

  it("reports runtime failures with exit 1 and no token", async () => {
    stdioMock.runStdio.mockRejectedValueOnce(new Error("boom"));
    const a = makeIo({ MEMORY_GITHUB_TOKEN: "secret-token" });
    expect(await main(["stdio", "--repo", "o/r"], a.io)).toBe(1);
    expect(a.err()).toContain("boom");
    expect(a.err()).not.toContain("secret-token");
  });
});

describe("runStdio wiring", () => {
  it("builds a GitHub store, a local actor and connects a stdio transport", async () => {
    const actual = await vi.importActual<typeof import("../src/cli/stdio.ts")>("../src/cli/stdio.ts");
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await actual.runStdio({ token: "tok", repo: "octo/memory", branch: "dev" });
      expect(wiring.stores[0]).toEqual({ owner: "octo", repo: "memory", branch: "dev", token: "tok" });
      const ctx = wiring.getContext?.() as { actor: unknown; now: () => Date };
      expect(ctx.actor).toEqual({ client: "claude-code-local", user: "local" });
      expect(ctx.now()).toBeInstanceOf(Date);
      expect(wiring.connect).toHaveBeenCalledTimes(1);
      expect(out).not.toHaveBeenCalled();
      const logged = spy.mock.calls.map((c) => String(c[0])).join("");
      expect(logged).not.toContain("tok\n");
      await actual.runStdio({ token: "tok", repo: "octo/memory", client: "x" });
      expect((wiring.getContext?.() as { actor: { client: string } }).actor.client).toBe("x");
      await expect(actual.runStdio({ token: "tok", repo: "bad" })).rejects.toThrow(/owner\/name/);
    } finally {
      spy.mockRestore();
      out.mockRestore();
    }
  });
});
