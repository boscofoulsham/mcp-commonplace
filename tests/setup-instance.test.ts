import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/worker/config.ts";
import { getValue } from "../scripts/toml-config.ts";
import { Sandbox } from "./setup-fakes.ts";

vi.setConfig({ testTimeout: 30_000 }); // each test starts many processes

let box: Sandbox;
beforeEach(() => {
  box = new Sandbox();
});
afterEach(() => box.remove());

const MAIN = ["--github-id", "1001", "--memory-repo", "snoozly/memory", "--client-id", "Iv1.mainmainmain"];
const setup = (...extra: string[]) => box.run("bash", [join(box.repo, "scripts/setup.sh"), ...extra]);
const NEW = ["--name", "newjob", "--github-id", "2002", "--memory-repo", "snoozly-new/memory", "--client-id", "Iv1.newjobnewjob"];
const second = (...extra: string[]) => box.script("new-instance.ts", [...NEW, ...extra]);
const vars = (text: string, key: string) => getValue(text, "vars", key);
const creates = () => box.state.calls.filter((c) => / create |^d1 create|^vectorize create/.test(c));

describe("setup.sh", () => {
  it("writes a config the Worker accepts, with the D1 binding and no placeholders left in it", () => {
    const r = setup(...MAIN);
    expect(r.out).toContain("answers 401");
    expect(r.status).toBe(0);
    const cfg = box.config();
    expect(getValue(cfg, "d1_databases", "database_name", ["binding", "RUNS_DB"])).toBe("mcp-commonplace-runs");
    expect(getValue(cfg, "kv_namespaces", "id", ["binding", "OAUTH_KV"])).toMatch(/^[0-9a-f]{32}$/);
    expect(cfg).not.toMatch(/^[^#\n]*= "[^"]*<[^"]*"/m);
    const loaded = loadConfig({
      MCP_RESOURCE: vars(cfg, "MCP_RESOURCE"),
      ALLOWED_GITHUB_IDS: vars(cfg, "ALLOWED_GITHUB_IDS"),
      ALLOWED_REDIRECT_HOSTS: vars(cfg, "ALLOWED_REDIRECT_HOSTS"),
      MEMORY_REPO: vars(cfg, "MEMORY_REPO"),
      GITHUB_CLIENT_ID: "x",
      GITHUB_CLIENT_SECRET: "x",
      MEMORY_GITHUB_TOKEN: "x",
    });
    expect(loaded.ok).toBe(true);
    expect(vars(cfg, "ALLOWED_REDIRECT_HOSTS")).toBe("claude.ai,localhost,127.0.0.1");
    expect(box.state.secrets["mcp-commonplace"]).toEqual(["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "MEMORY_GITHUB_TOKEN"]);
    expect(cfg).not.toMatch(/^\[ai\]/m);
  });

  it("adds the memory object to a config written before there was one, once", () => {
    expect(setup(...MAIN).status).toBe(0);
    const path = join(box.repo, "wrangler.local.toml");
    const blocksOf = (t: string): string[] => t.split("\n").filter((l) => /^\[\[(durable_objects\.bindings|migrations)\]\]/.test(l));
    expect(blocksOf(box.config())).toHaveLength(2);
    const old = box.config().replace(/^\[\[durable_objects\.bindings\]\][^]*?new_sqlite_classes = .*\n/m, "");
    expect(blocksOf(old)).toEqual([]);
    writeFileSync(path, old);
    for (let i = 0; i < 2; i++) {
      expect(setup().status).toBe(0);
      expect(blocksOf(box.config())).toEqual(["[[durable_objects.bindings]]", "[[migrations]]"]);
      expect(box.config()).toContain('name = "MEMORY_ENGINE"\nclass_name = "MemoryEngine"');
      expect(box.config()).toContain('tag = "v1"\nnew_sqlite_classes = ["MemoryEngine"]');
    }
  });

  it("adds the nightly schedule to a config written before there was one, once, and leaves the owner's own alone", () => {
    expect(setup(...MAIN).status).toBe(0);
    const path = join(box.repo, "wrangler.local.toml");
    const crons = (t: string): string[] => t.split("\n").filter((l) => /^(\[triggers\]|crons)/.test(l));
    const wanted = ["[triggers]", 'crons = ["17 3 * * *"]'];
    expect(crons(box.config())).toEqual(wanted);
    const old = box.config().replace(/^\[triggers\]\n.*\n/m, "");
    expect(crons(old)).toEqual([]);
    writeFileSync(path, old);
    for (let i = 0; i < 2; i++) {
      expect(setup().status).toBe(0);
      expect(crons(box.config())).toEqual(wanted);
    }
    writeFileSync(path, box.config().replace('crons = ["17 3 * * *"]', "crons = []"));
    expect(setup().status).toBe(0);
    expect(crons(box.config())).toEqual(["[triggers]", "crons = []"]);
  });

  it("is safe to run again: nothing new is created, secrets are not asked twice, edits survive", () => {
    expect(setup(...MAIN).status).toBe(0);
    appendFileSync(join(box.repo, "wrangler.local.toml"), "\n# my own note\n");
    const before = creates();
    box.change((s) => void (s.calls = []));
    const r = setup();
    expect(r.status).toBe(0);
    expect(creates()).toEqual([]);
    expect(before.length).toBe(2);
    expect(box.state.calls.filter((c) => c.startsWith("secret put"))).toEqual([]);
    expect(box.config()).toContain("# my own note");
    expect(vars(box.config(), "MEMORY_REPO")).toBe("snoozly/memory");
  });

  it("keeps the old flags, and finishes a run that failed part way without a second KV namespace", () => {
    box.change((s) => void (s.failD1 = true));
    expect(setup(...MAIN).status).toBe(1);
    box.change((s) => void (s.failD1 = false));
    expect(setup(...MAIN).status).toBe(0);
    expect(box.state.kv).toHaveLength(1);
    const r = setup("--kv-id", "f".repeat(32), "--url", "https://memory.invented.example");
    expect(r.status).toBe(0);
    expect(getValue(box.config(), "kv_namespaces", "id", ["binding", "OAUTH_KV"])).toBe("f".repeat(32));
    expect(vars(box.config(), "MCP_RESOURCE")).toBe("https://memory.invented.example/mcp");
  });

  it("adds other apps' redirect hosts only when asked", () => {
    expect(setup(...MAIN, "--allow-app", "chatgpt").status).toBe(0);
    expect(vars(box.config(), "ALLOWED_REDIRECT_HOSTS")).toBe("claude.ai,localhost,127.0.0.1,chatgpt.com");
    expect(setup("--remove-host", "chatgpt.com").status).toBe(0);
    expect(vars(box.config(), "ALLOWED_REDIRECT_HOSTS")).toBe("claude.ai,localhost,127.0.0.1");
    expect(setup("--allow-app", "grok").status).toBe(1);
    expect(setup("--allow-host", "https://grok.com/x").status).toBe(1);
  });

  it("sets up hybrid search on request", () => {
    expect(setup(...MAIN, "--hybrid").status).toBe(0);
    const cfg = box.config();
    expect(getValue(cfg, "vectorize", "index_name", ["binding", "VECTORIZE"])).toBe("mcp-commonplace-memory");
    expect(getValue(cfg, "kv_namespaces", "id", ["binding", "INDEX_KV"])).toMatch(/^[0-9a-f]{32}$/);
    expect(cfg).toMatch(/^\[ai\]\nbinding = "AI"/m);
  });

  it("refuses bad input before touching anything, and prints help", () => {
    expect(setup("--github-id", "octocat", "--memory-repo", "a/b").status).toBe(1);
    expect(setup("--nonsense").status).toBe(1);
    const help = setup("--help").out;
    expect(help).toContain("--allow-app");
    expect(help.trimEnd()).toMatch(/no API token\.$/);
    expect(box.state.calls).toEqual([]);
  });
});

describe("new-instance", () => {
  beforeEach(() => {
    expect(setup(...MAIN, "--hybrid").status).toBe(0);
    box.change((s) => {
      s.calls = [];
      s.repos["snoozly-new/memory"] = { private: true, files: ["README.md"] };
    });
  });

  it("prints a plan on a dry run and changes nothing", () => {
    const r = second("--dry-run");
    expect(r.status).toBe(0);
    for (const text of ["mcp-commonplace-newjob", "commonplace-newjob", "wrangler.newjob.toml", "mcp-commonplace-newjob-memory"]) expect(r.out).toContain(text);
    expect(box.state.calls).toEqual([]);
    expect(box.has(join(box.repo, "wrangler.newjob.toml"))).toBe(false);
  });

  it("creates separate resources and shows them side by side", () => {
    const r = second();
    expect(r.out).toContain("Separation: each resource side by side");
    expect(r.status).toBe(0);
    const main = box.config();
    const mine = box.config("newjob");
    const ids = (t: string) => [...t.matchAll(/^(?:id|database_id|index_name) = "([^"]+)"/gm)].map((m) => m[1]);
    expect(ids(mine)).toHaveLength(4);
    expect(ids(mine).filter((id) => ids(main).includes(id))).toEqual([]);
    expect(getValue(mine, "", "name")).toBe("mcp-commonplace-newjob");
    expect(vars(mine, "MEMORY_REPO")).toBe("snoozly-new/memory");
    expect(vars(mine, "MCP_RESOURCE")).toBe("https://mcp-commonplace-newjob.invented.workers.dev/mcp");
    expect(r.out).toContain("--name commonplace-newjob");
    expect(box.state.secrets["mcp-commonplace-newjob"]).toHaveLength(3);

    box.change((s) => void (s.calls = []));
    expect(second().status).toBe(0);
    expect(creates()).toEqual([]);
  });

  it("takes nothing from a wrangler.toml that was filled in for the main instance", () => {
    const main = box.config();
    writeFileSync(join(box.repo, "wrangler.toml"), main);
    const r = second();
    expect(r.status).toBe(0);
    const mine = box.config("newjob");
    for (const m of main.matchAll(/^(?:id|database_id|index_name|MCP_RESOURCE|MEMORY_REPO) = "([^"]+)"/gm)) expect(mine.replace(/^#.*$/gm, "")).not.toContain(`"${m[1]}"`);
    expect(mine).not.toContain("Iv1.mainmainmain");
  });

  it.each([
    ["the main memory repo", ["--memory-repo", "Snoozly/Memory"], "memory repo"],
    ["the main OAuth app", ["--client-id", "Iv1.mainmainmain"], "OAuth app"],
  ])("refuses %s", (_label, extra, message) => {
    const r = second(...extra);
    expect(r.status).toBe(1);
    expect(r.out).toContain("would not be separate");
    expect(r.out).toContain(message);
    expect(box.state.calls).toEqual([]);
  });

  it("refuses a config that was edited to share an id, before deploying", () => {
    expect(second().status).toBe(0);
    const mainKv = getValue(box.config(), "kv_namespaces", "id", ["binding", "OAUTH_KV"]) as string;
    const path = join(box.repo, "wrangler.newjob.toml");
    writeFileSync(path, box.config("newjob").replace(/^id = "[^"]+"/m, `id = "${mainKv}"`));
    box.change((s) => void (s.calls = []));
    const r = second();
    expect(r.out).toContain("KV namespace id");
    expect(r.status).toBe(1);
    expect(box.state.calls.some((c) => c.startsWith("deploy"))).toBe(false);
  });

  it("never adopts a resource that already exists on the account", () => {
    box.change((s) => {
      s.workers.push("mcp-commonplace-newjob");
      s.d1.push({ name: "mcp-commonplace-newjob-runs", uuid: "x" });
    });
    const r = second();
    expect(r.status).toBe(1);
    expect(r.out).toContain("a Worker called mcp-commonplace-newjob");
    expect(r.out).toContain("D1 database");
    expect(creates()).toEqual([]);
  });

  it("refuses a memory repo that is public or already has memory in it", () => {
    box.change((s) => void (s.repos["snoozly-new/memory"] = { private: true, files: ["profile.md"] }));
    expect(second().out).toContain("starts empty");
    box.change((s) => void (s.repos["snoozly-new/memory"] = { private: false, files: [] }));
    expect(second().out).toContain("is not private");
    expect(creates()).toEqual([]);
  });

  describe("once it is in use", () => {
    const again = (...extra: string[]) => box.script("new-instance.ts", ["--name", "newjob", ...extra]);
    const holds = (name: string, files: string[], isPrivate = true) => box.change((s) => void (s.repos[name] = { private: isPrivate, files }));

    it("still takes a new app or new secrets although the repo now holds memory", () => {
      expect(second().status).toBe(0);
      holds("snoozly-new/memory", ["README.md", "profile.md", "topics"]);
      const main = box.config();
      expect(again("--allow-app", "chatgpt").out).toContain("already in use by this instance");
      expect(vars(box.config("newjob"), "ALLOWED_REDIRECT_HOSTS")).toBe("claude.ai,localhost,127.0.0.1,chatgpt.com");
      expect(again("--remove-host", "chatgpt.com").status).toBe(0);
      expect(vars(box.config("newjob"), "ALLOWED_REDIRECT_HOSTS")).toBe("claude.ai,localhost,127.0.0.1");
      box.change((s) => void (s.calls = []));
      expect(again("--reset-secrets").status).toBe(0);
      expect(box.state.calls.filter((c) => c.startsWith("secret put"))).toHaveLength(3);
      expect(box.config()).toBe(main);
    });

    it("still refuses a repo that became public, or a different repo that is not empty", () => {
      expect(second().status).toBe(0);
      holds("snoozly-new/memory", ["profile.md"], false);
      expect(again().out).toContain("is not private");
      holds("snoozly-new/other", ["profile.md"]);
      expect(again("--memory-repo", "snoozly-new/other").out).toContain("starts empty");
    });

    it("does not add on a later run what the first run was told to leave out", () => {
      expect(second("--no-hybrid", "--no-runs").status).toBe(0);
      box.change((s) => void (s.calls = []));
      expect(again("--allow-app", "chatgpt").status).toBe(0);
      expect(creates()).toEqual([]);
      expect(again("--hybrid", "--runs").status).toBe(0);
      expect(creates()).toHaveLength(3);
      box.change((s) => void (s.calls = []));
      expect(again().status).toBe(0);
      expect(creates()).toEqual([]);
    });
  });

  it("carries on after a first deploy that uploaded the Worker and then failed", () => {
    box.change((s) => void (s.failDeploy = true));
    expect(second().status).toBe(1);
    expect(box.state.workers).toContain("mcp-commonplace-newjob");
    box.change((s) => void (s.failDeploy = false));
    const r = second();
    expect(r.out).toContain("Separation: each resource side by side");
    expect(r.status).toBe(0);
  });

  it("checks for an empty repo until the instance could first have written to it", () => {
    box.change((s) => void (s.failDeploy = true));
    expect(second().status).toBe(1);
    box.change((s) => {
      s.failDeploy = false;
      s.repos["snoozly-new/memory"] = { private: true, files: ["profile.md"] };
    });
    expect(second().out).toContain("starts empty");
  });

  it("needs to know the main instance, and a sensible name", () => {
    expect(box.script("new-instance.ts", [...NEW, "--name", "local"]).status).toBe(1);
    box.run("rm", [join(box.repo, "wrangler.local.toml")]);
    const r = second("--dry-run");
    expect(r.out).toContain("cannot prove separation");
    expect(second("--dry-run", "--main-repo", "snoozly/memory").status).toBe(0);
    expect(second("--dry-run", "--main-repo", "snoozly-new/memory").out).toContain("already used");
  });
});
