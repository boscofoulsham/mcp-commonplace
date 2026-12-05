import { describe, expect, it } from "vitest";
import { checkResource, loadConfig, type ConfigInput } from "../src/worker/config.ts";

const SECRET = "synthetic-client-secret-0001";
const TOKEN = "github_pat_synthetic_0002";

const VALID: ConfigInput = {
  MCP_RESOURCE: "https://mcp-commonplace.example.workers.dev/mcp",
  ALLOWED_GITHUB_IDS: "1001, 1002",
  MEMORY_REPO: "alice/memory",
  GITHUB_CLIENT_ID: "Iv1.synthetic",
  GITHUB_CLIENT_SECRET: SECRET,
  MEMORY_GITHUB_TOKEN: TOKEN,
};

function problems(env: ConfigInput): string[] {
  const r = loadConfig(env);
  return r.ok ? [] : r.problems;
}

describe("loadConfig", () => {
  it("parses a valid config with defaults", () => {
    const r = loadConfig(VALID);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config.resource).toBe(VALID.MCP_RESOURCE);
    expect([...r.config.allowedGithubIds]).toEqual(["1001", "1002"]);
    expect(r.config.allowedRedirectHosts).toEqual(["claude.ai", "localhost", "127.0.0.1"]);
    expect(r.config.memoryRepo).toEqual({ owner: "alice", repo: "memory" });
    expect(r.config.memoryBranch).toBe("main");
    expect(r.config.commitAuthor).toBeUndefined();
    expect(r.config.githubClientSecret).toBe(SECRET);
    expect(r.config.memoryGithubToken).toBe(TOKEN);
  });

  it("accepts optional settings", () => {
    const r = loadConfig({
      ...VALID,
      ALLOWED_REDIRECT_HOSTS: "Claude.ai, localhost",
      MEMORY_BRANCH: "memory/live",
      COMMIT_AUTHOR_NAME: "mcp-commonplace",
      COMMIT_AUTHOR_EMAIL: "bot@example.com",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config.allowedRedirectHosts).toEqual(["claude.ai", "localhost"]);
    expect(r.config.memoryBranch).toBe("memory/live");
    expect(r.config.commitAuthor).toEqual({ name: "mcp-commonplace", email: "bot@example.com" });
  });

  it("allows http on localhost for wrangler dev", () => {
    expect(loadConfig({ ...VALID, MCP_RESOURCE: "http://localhost:8787/mcp" }).ok).toBe(true);
    expect(loadConfig({ ...VALID, MCP_RESOURCE: "http://127.0.0.1:8787/mcp" }).ok).toBe(true);
  });

  it("requires at least one numeric GitHub id", () => {
    expect(problems({ ...VALID, ALLOWED_GITHUB_IDS: "" }).join()).toMatch(/ALLOWED_GITHUB_IDS/);
    expect(problems({ ...VALID, ALLOWED_GITHUB_IDS: undefined }).join()).toMatch(/ALLOWED_GITHUB_IDS/);
    expect(problems({ ...VALID, ALLOWED_GITHUB_IDS: " , " }).join()).toMatch(/at least one/);
    expect(problems({ ...VALID, ALLOWED_GITHUB_IDS: "octocat" }).join()).toMatch(/numeric/);
  });

  it("rejects every wrangler.toml placeholder", () => {
    const fromToml: ConfigInput = {
      ...VALID,
      MCP_RESOURCE: "https://mcp-commonplace.<your-subdomain>.workers.dev/mcp",
      ALLOWED_GITHUB_IDS: "<your-numeric-github-id>",
      MEMORY_REPO: "<owner>/<private-memory-repo>",
    };
    const p = problems(fromToml);
    expect(p).toContain("MCP_RESOURCE still holds a placeholder value");
    expect(p).toContain("ALLOWED_GITHUB_IDS still holds a placeholder value");
    expect(p).toContain("MEMORY_REPO still holds a placeholder value");
    expect(problems({ ...VALID, GITHUB_CLIENT_SECRET: "<secret>" })).toEqual(["GITHUB_CLIENT_SECRET still holds a placeholder value"]);
    expect(problems({ ...VALID, COMMIT_AUTHOR_NAME: "x", COMMIT_AUTHOR_EMAIL: "<you>@users.noreply.github.com" }).join()).toMatch(
      /COMMIT_AUTHOR_EMAIL still holds a placeholder/,
    );
    expect(problems({ ...VALID, ALLOWED_GITHUB_IDS: "1001,<another-id>" }).join()).toMatch(/placeholder/);
  });

  it("requires every secret, without echoing values", () => {
    const p = problems({ ...VALID, GITHUB_CLIENT_ID: "", GITHUB_CLIENT_SECRET: undefined, MEMORY_GITHUB_TOKEN: "  " });
    expect(p).toHaveLength(3);
    expect(p.join()).toMatch(/wrangler secret put GITHUB_CLIENT_SECRET/);
    const bad = problems({ ...VALID, MCP_RESOURCE: "ftp://x", MEMORY_REPO: "nope" }).join();
    expect(bad).not.toContain(SECRET);
    expect(bad).not.toContain(TOKEN);
  });

  it("validates MEMORY_REPO and MEMORY_BRANCH", () => {
    for (const repo of ["alice", "alice/", "/memory", "a/b/c", "alice/..", "al ice/memory"]) {
      expect(problems({ ...VALID, MEMORY_REPO: repo }).join(), repo).toMatch(/MEMORY_REPO/);
    }
    for (const branch of ["../main", "main..x", "/main", "feature branch"]) {
      expect(problems({ ...VALID, MEMORY_BRANCH: branch }).join(), branch).toMatch(/MEMORY_BRANCH/);
    }
  });

  it("requires both commit author fields, on one line", () => {
    expect(problems({ ...VALID, COMMIT_AUTHOR_NAME: "Bot" }).join()).toMatch(/together/);
    expect(problems({ ...VALID, COMMIT_AUTHOR_NAME: "Bot\nMemory-Client: x", COMMIT_AUTHOR_EMAIL: "b@example.com" }).join()).toMatch(/one line/);
    expect(problems({ ...VALID, COMMIT_AUTHOR_NAME: "Bot", COMMIT_AUTHOR_EMAIL: "not-an-email" }).join()).toMatch(/email/);
  });

  it("validates redirect hosts", () => {
    expect(problems({ ...VALID, ALLOWED_REDIRECT_HOSTS: "https://claude.ai" }).join()).toMatch(/bare hostnames/);
    expect(problems({ ...VALID, ALLOWED_REDIRECT_HOSTS: "localhost:3000" }).join()).toMatch(/bare hostnames/);
  });
});

describe("checkResource", () => {
  it("accepts canonical https /mcp URLs", () => {
    expect(checkResource("https://mcp.example.com/mcp")).toBeNull();
    expect(checkResource("https://mcp.example.com:8443/mcp")).toBeNull();
  });

  it("rejects everything else", () => {
    for (const bad of [
      "http://mcp.example.com/mcp",
      "https://mcp.example.com/",
      "https://mcp.example.com/mcp/",
      "https://mcp.example.com/api/mcp",
      "https://MCP.example.com/mcp",
      "https://mcp.example.com:443/mcp",
      "https://mcp.example.com/mcp?x=1",
      "https://u:p@mcp.example.com/mcp",
      "mcp.example.com/mcp",
      "",
    ]) {
      expect(checkResource(bad), bad).not.toBeNull();
    }
  });
});
