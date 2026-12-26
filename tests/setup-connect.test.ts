import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIENTS, howTo, instruction, withBlock } from "../scripts/connect.ts";
import { Sandbox } from "./setup-fakes.ts";

const URL_ = "https://memory.invented.example/mcp";
vi.setConfig({ testTimeout: 30_000 }); // each test starts many processes

let box: Sandbox;
beforeEach(() => {
  box = new Sandbox();
});
afterEach(() => box.remove());

const connect = (...args: string[]) => box.script("connect.ts", args);
const at = (path: string) => join(box.home, path);
const put = (path: string, text: string) => {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(at(path), text);
};
const backups = (dir: string) => readdirSync(at(dir)).filter((f) => f.includes("commonplace-backup"));

describe("printing", () => {
  it("has one block per app and writes nothing", () => {
    const r = connect("--url", URL_);
    expect(r.status).toBe(0);
    for (const client of CLIENTS) expect(r.out).toContain(`[${client}]`);
    expect(readdirSync(box.home)).toEqual([]);
    expect(howTo("codex", "commonplace", URL_)).toContain(`codex mcp add commonplace --url ${URL_}`);
  });

  it("names the command that changes the server being connected, not another one", () => {
    const hint = (url: string, client: string, ...extra: string[]) => connect("--url", url, "--client", client, ...extra).out;
    const config = (file: string, worker: string, url: string) =>
      writeFileSync(join(box.repo, file), `name = "${worker}"\n[vars]\nMCP_RESOURCE = "${url}"\n`);
    config("wrangler.local.toml", "mcp-commonplace", URL_);
    config("wrangler.newjob.toml", "mcp-commonplace-newjob", "https://work.invented.example/mcp");
    config("wrangler.staging.toml", "something-else", "https://staging.invented.example/mcp");

    const main = hint(URL_, "chatgpt", "--name", "commonplace-odd");
    expect(main).toContain("scripts/setup.sh --allow-app chatgpt");
    expect(main).not.toContain("new-instance.ts");
    // By its URL in a local config, by its Worker's own address, by the connector name.
    for (const r of [
      hint("https://work.invented.example/mcp", "chatgpt"),
      hint("https://mcp-commonplace-newjob.invented.workers.dev/mcp", "chatgpt"),
      hint("https://elsewhere.invented.example/mcp", "chatgpt", "--name", "commonplace-newjob"),
    ]) {
      expect(r).toContain("node scripts/new-instance.ts --name newjob --allow-app chatgpt");
      expect(r).not.toContain("setup.sh");
    }
    expect(hint("https://work.invented.example/mcp", "grok")).toContain("node scripts/new-instance.ts --name newjob --allow-host");
    expect(hint("https://staging.invented.example/mcp", "chatgpt")).toContain("ALLOWED_REDIRECT_HOSTS in wrangler.staging.toml");
  });

  it.each([["http://memory.invented.example/mcp"], ["https://memory.invented.example/"], ["https://a.example/$(id)/mcp"]])("refuses the URL %s", (url) => {
    expect(connect("--url", url).status).toBe(1);
  });

  it("refuses an unknown app or an unsafe name", () => {
    expect(connect("--url", URL_, "--client", "emacs").status).toBe(1);
    expect(connect("--url", URL_, "--name", 'x"]').status).toBe(1);
  });
});

describe("Codex", () => {
  const OTHER = 'model = "invented"\n\n[mcp_servers.other]\nurl = "https://other.invented.example/mcp"\n';

  it("adds, repeats without change, and removes only its own entry", () => {
    put(".codex/config.toml", OTHER);
    expect(connect("--url", URL_, "--client", "codex", "--write").status).toBe(0);
    const written = box.read(at(".codex/config.toml"));
    expect(written).toContain(OTHER);
    expect(written).toContain(`[mcp_servers.commonplace]\nurl = "${URL_}"`);
    expect(backups(".codex")).toHaveLength(1);
    expect(box.read(at(".codex/AGENTS.md"))).toContain("memory_brief");

    expect(connect("--url", URL_, "--client", "codex", "--write").out).toContain("already there");
    expect(box.read(at(".codex/config.toml"))).toBe(written);
    expect(backups(".codex")).toHaveLength(1);

    // Codex may add a sub-table of its own after ours: it goes too.
    writeFileSync(at(".codex/config.toml"), `${written}\n[mcp_servers.commonplace.oauth]\nclient_id = "invented"\n\n[profiles.x]\nmodel = "y"\n`);
    expect(connect("--remove", "--client", "codex").status).toBe(0);
    expect(box.read(at(".codex/config.toml"))).toBe(`${OTHER}\n[profiles.x]\nmodel = "y"\n`);
    expect(box.read(at(".codex/AGENTS.md"))).not.toContain("memory_brief");
  });

  it("does not overwrite an entry that points elsewhere, or a form it cannot edit", () => {
    for (const text of [
      '[mcp_servers."commonplace"]\nurl = "https://else.invented.example/mcp"\n',
      'mcp_servers = { commonplace = { url = "x" } }\n',
      '[mcp_servers]\ncommonplace.url = "https://else.invented.example/mcp"\n',
      '[mcp_servers]\nother.url = "x"\n"commonplace" . url = "x"\n',
      '[mcp_servers]\ncommonplace = { url = "x" }\n',
      'mcp_servers."commonplace".url = "x"\n',
    ]) {
      put(".codex/config.toml", text);
      expect(connect("--url", URL_, "--client", "codex", "--write").status).toBe(1);
      expect(box.read(at(".codex/config.toml"))).toBe(text);
    }
  });

  it("is not put off by the same key in an unrelated table", () => {
    put(".codex/config.toml", '[profiles]\ncommonplace.model = "x"\n');
    expect(connect("--url", URL_, "--client", "codex", "--write").status).toBe(0);
  });

  it("leaves blank lines elsewhere alone when it removes its entry", () => {
    const spaced = 'model = "x"\n\n\n\n[mcp_servers.other]\nurl = "y"\n';
    const tail = '[profiles.a]\nmodel = "a"\n\n\n\n[profiles.b]\nmodel = "b"\n';
    put(".codex/config.toml", spaced);
    connect("--url", URL_, "--client", "codex", "--write");
    writeFileSync(at(".codex/config.toml"), `${box.read(at(".codex/config.toml"))}\n${tail}`);
    expect(connect("--remove", "--client", "codex").status).toBe(0);
    expect(box.read(at(".codex/config.toml"))).toBe(`${spaced}\n${tail}`);
  });

  it("writes the instruction to the override file when that is the one Codex reads", () => {
    put(".codex/AGENTS.override.md", "Mine.\n");
    expect(connect("--url", URL_, "--client", "codex", "--write").status).toBe(0);
    expect(box.read(at(".codex/AGENTS.override.md"))).toMatch(/^Mine\.\n\n<!-- mcp-commonplace:start commonplace -->/);
    expect(box.has(at(".codex/AGENTS.md"))).toBe(false);
  });
});

describe("Gemini CLI", () => {
  it("keeps other settings, is idempotent and removes cleanly", () => {
    put(".gemini/settings.json", JSON.stringify({ theme: "x", mcpServers: { other: { command: "node" } } }));
    put(".gemini/GEMINI.md", "# Mine\n");
    expect(connect("--url", URL_, "--write").status).toBe(0);
    const json = () => JSON.parse(box.read(at(".gemini/settings.json"))) as Record<string, unknown>;
    expect(json()).toEqual({ theme: "x", mcpServers: { other: { command: "node" }, commonplace: { httpUrl: URL_ } } });
    connect("--url", URL_, "--write");
    expect(backups(".gemini")).toHaveLength(2); // one for settings.json, one for GEMINI.md
    expect(connect("--remove", "--client", "gemini-cli").status).toBe(0);
    expect(json()).toEqual({ theme: "x", mcpServers: { other: { command: "node" } } });
    expect(box.read(at(".gemini/GEMINI.md"))).toBe("# Mine\n");
  });

  it("leaves a settings file with comments alone", () => {
    put(".gemini/settings.json", '{ // mine\n "theme": "x" }\n');
    const r = connect("--url", URL_, "--client", "gemini-cli", "--write");
    expect(r.status).toBe(1);
    expect(box.read(at(".gemini/settings.json"))).toBe('{ // mine\n "theme": "x" }\n');
    expect(box.has(at(".gemini/GEMINI.md"))).toBe(false);
  });
});

describe("Claude Code", () => {
  it("goes through the claude command, and keeps two instances apart", () => {
    box.fakeClaude();
    put(".claude.json", JSON.stringify({ mcpServers: { other: { type: "http", url: "https://o.invented.example/mcp" } } }));
    expect(connect("--url", URL_, "--write").status).toBe(0);
    const second = connect("--url", "https://work.invented.example/mcp", "--name", "commonplace-newjob", "--write");
    expect(second.out).toContain("another commonplace instance");
    expect(connect("--remove", "--client", "claude-code").status).toBe(0);
    const servers = (JSON.parse(box.read(at(".claude.json"))) as { mcpServers: Record<string, unknown> }).mcpServers;
    expect(Object.keys(servers)).toEqual(["other", "commonplace-newjob"]);
    const md = box.read(at(".claude/CLAUDE.md"));
    expect(md).toContain("start commonplace-newjob");
    expect(md).not.toContain("start commonplace -->");
  });

  it("says which command to run when claude is not installed", () => {
    const r = connect("--url", URL_, "--client", "claude-code", "--write");
    expect(r.status).toBe(1);
    expect(r.out).toContain("claude mcp add --transport http --scope user commonplace");
    expect(box.has(at(".claude/CLAUDE.md"))).toBe(false);
  });
});

describe("standing instruction", () => {
  it("is replaced in place, keeps the text around it and refuses a broken marker", () => {
    const block = instruction("commonplace");
    const text = `before\n\n${block.replace("long-term", "old")}\n\nafter\n`;
    expect(withBlock(text, "commonplace", block)).toBe(`before\n\n${block}\n\nafter\n`);
    expect(withBlock(text, "commonplace", null)).toBe("before\n\nafter\n");
    expect(() => withBlock("<!-- mcp-commonplace:start commonplace -->\n", "commonplace", null)).toThrow(/end marker/);
  });
});
