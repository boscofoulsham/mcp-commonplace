import { describe, expect, it } from "vitest";
import {
  isAllowed,
  isRedirectAllowed,
  isValidClientLabel,
  normaliseClientLabel,
  parseHosts,
  parseIds,
} from "../src/worker/allowlist.ts";

const HOSTS = parseHosts("claude.ai,localhost,127.0.0.1");

describe("parseIds and isAllowed", () => {
  it("parses numeric ids, ignoring blanks and spaces", () => {
    const { ids, invalid } = parseIds(" 1001, 22 ,,");
    expect([...ids]).toEqual(["1001", "22"]);
    expect(invalid).toEqual([]);
  });

  it("reports logins and placeholders as invalid", () => {
    const { ids, invalid } = parseIds("1001,octocat,<your-numeric-github-id>,0123");
    expect([...ids]).toEqual(["1001"]);
    expect(invalid).toEqual(["octocat", "<your-numeric-github-id>", "0123"]);
  });

  it("matches numbers and strings, never logins", () => {
    const { ids } = parseIds("1001,1002");
    expect(isAllowed(ids, 1001)).toBe(true);
    expect(isAllowed(ids, "1002")).toBe(true);
    expect(isAllowed(ids, 3)).toBe(false);
    expect(isAllowed(ids, "octocat")).toBe(false);
    expect(isAllowed(ids, undefined)).toBe(false);
    expect(isAllowed(ids, " 1001")).toBe(false);
    expect(isAllowed(["1001"], 1001)).toBe(true);
  });

  it("an empty list allows nobody", () => {
    expect(isAllowed(parseIds("").ids, 1)).toBe(false);
    expect(isAllowed(parseIds(undefined).ids, 1)).toBe(false);
  });
});

describe("isRedirectAllowed", () => {
  it("accepts Claude's hosted callback", () => {
    expect(isRedirectAllowed("https://claude.ai/api/mcp/auth_callback", HOSTS)).toBe(true);
  });

  it("accepts loopback on any port, over http", () => {
    expect(isRedirectAllowed("http://localhost:3118/callback", HOSTS)).toBe(true);
    expect(isRedirectAllowed("http://127.0.0.1:50123/callback", HOSTS)).toBe(true);
    expect(isRedirectAllowed("http://localhost/callback", HOSTS)).toBe(true);
  });

  it("requires https on the default port for other hosts", () => {
    expect(isRedirectAllowed("http://claude.ai/api/mcp/auth_callback", HOSTS)).toBe(false);
    expect(isRedirectAllowed("https://claude.ai:8443/api/mcp/auth_callback", HOSTS)).toBe(false);
  });

  it("matches hosts exactly", () => {
    expect(isRedirectAllowed("https://evil.example/cb", HOSTS)).toBe(false);
    expect(isRedirectAllowed("https://claude.ai.evil.example/cb", HOSTS)).toBe(false);
    expect(isRedirectAllowed("https://evil.claude.ai/cb", HOSTS)).toBe(false);
    expect(isRedirectAllowed("https://notclaude.ai/cb", HOSTS)).toBe(false);
    expect(isRedirectAllowed("http://localhost.evil.example/cb", HOSTS)).toBe(false);
  });

  it("refuses userinfo, fragments, other schemes and junk", () => {
    expect(isRedirectAllowed("https://user:pw@claude.ai/cb", HOSTS)).toBe(false);
    expect(isRedirectAllowed("https://evil.example@claude.ai/cb", HOSTS)).toBe(false);
    expect(isRedirectAllowed("https://claude.ai/cb#frag", HOSTS)).toBe(false);
    expect(isRedirectAllowed("javascript:alert(1)", HOSTS)).toBe(false);
    expect(isRedirectAllowed("com.example.app:/cb", HOSTS)).toBe(false);
    expect(isRedirectAllowed("not a url", HOSTS)).toBe(false);
  });

  it("is case-insensitive on the host and honours the configured list", () => {
    expect(isRedirectAllowed("https://CLAUDE.AI/cb", HOSTS)).toBe(true);
    expect(isRedirectAllowed("http://localhost:1/cb", ["claude.ai"])).toBe(false);
  });
});

describe("normaliseClientLabel", () => {
  it("slugifies free text", () => {
    expect(normaliseClientLabel("Claude Work")).toBe("claude-work");
    expect(normaliseClientLabel("  claude_code!! ")).toBe("claude-code");
    expect(normaliseClientLabel("Grök")).toBe("grok");
  });

  it("caps the length at 32 without a trailing hyphen", () => {
    const label = normaliseClientLabel("a".repeat(31) + " bbbb");
    expect(label).toBe("a".repeat(31));
    expect(normaliseClientLabel("x".repeat(80))).toHaveLength(32);
  });

  it("falls back to client", () => {
    expect(normaliseClientLabel("")).toBe("client");
    expect(normaliseClientLabel("!!!")).toBe("client");
    expect(normaliseClientLabel(undefined)).toBe("client");
    expect(normaliseClientLabel(null)).toBe("client");
  });

  it("removes anything that could reach a commit trailer", () => {
    expect(normaliseClientLabel("work\nMemory-User: mallory")).toBe("work-memory-user-mallory");
  });

  it("isValidClientLabel is strict", () => {
    expect(isValidClientLabel("claude-work")).toBe(true);
    expect(isValidClientLabel("Claude")).toBe(false);
    expect(isValidClientLabel("")).toBe(false);
    expect(isValidClientLabel("a".repeat(33))).toBe(false);
    expect(isValidClientLabel(42)).toBe(false);
  });
});
