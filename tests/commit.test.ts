import { describe, expect, it } from "vitest";
import { commitMessage, sanitiseCommitValue } from "../src/store/commit.ts";

const info = { tool: "memory_append", actor: { client: "claude-work", user: "octocat" } };

function trailerLines(message: string): string[] {
  // Trailers are the lines after the first blank line, as `git interpret-trailers` reads them.
  const body = message.split("\n\n").slice(1).join("\n\n");
  return body.split("\n").filter((l) => /^[A-Za-z-]+: /.test(l));
}

describe("commitMessage", () => {
  it("formats a subject, a blank line and the audit trailers", () => {
    expect(commitMessage("put", "topics/agent-lessons.md", info)).toBe(
      "memory: memory_append topics/agent-lessons.md\n\n" +
        "Memory-Client: claude-work\nMemory-User: octocat\nMemory-Tool: memory_append\n",
    );
  });

  it("adds Memory-Client-Info when the client reported a name", () => {
    const msg = commitMessage("create", "profile.md", {
      tool: "memory_write",
      actor: { client: "claude-code", user: "octocat", clientInfo: "Claude Code" },
    });
    expect(msg.split("\n")).toEqual([
      "memory: memory_write profile.md",
      "",
      "Memory-Client: claude-code",
      "Memory-User: octocat",
      "Memory-Tool: memory_write",
      "Memory-Client-Info: Claude Code",
      "",
    ]);
  });

  it("falls back to the operation when the tool name is empty", () => {
    expect(commitMessage("delete", "people/ada.md", { ...info, tool: "" }).split("\n")[0]).toBe(
      "memory: delete people/ada.md",
    );
  });

  it("cannot be given extra trailers or lines through any value", () => {
    const nasty = {
      tool: "memory_write\nMemory-Client: forged",
      actor: {
        client: "claude-work\r\nMemory-User: mallory",
        user: "octocat\n\nSigned-off-by: someone",
        clientInfo: "Evil\nMemory-Tool: memory_delete\u0000",
      },
    };
    const msg = commitMessage("put", "topics/x.md\nMemory-Client: grok", nasty);
    const lines = msg.split("\n");
    // Subject, blank, four trailers, trailing empty string.
    expect(lines).toHaveLength(7);
    const trailers = trailerLines(msg);
    expect(trailers.map((l) => l.split(":")[0])).toEqual([
      "Memory-Client",
      "Memory-User",
      "Memory-Tool",
      "Memory-Client-Info",
    ]);
    expect(trailers[0]).toBe("Memory-Client: claude-work Memory-User: mallory");
    expect(lines[0]).toBe("memory: memory_write Memory-Client: forged topics/x.md Memory-Client: grok");
    expect(msg).not.toMatch(/\r/);
  });

  it("strips Unicode line separators and bidirectional controls", () => {
    const ls = String.fromCodePoint(0x2028);
    const rlo = String.fromCodePoint(0x202e);
    const zwsp = String.fromCodePoint(0x200b);
    const del = String.fromCodePoint(0x7f);
    const nel = String.fromCodePoint(0x85);
    const value = `a${ls}b${rlo}c${zwsp}d${del}e${nel}f\tg`;
    expect(sanitiseCommitValue(value)).toBe("a b c d e f g");
  });

  it("caps every value at 100 characters without splitting emoji", () => {
    const long = "x".repeat(99) + "\u{1F98A}" + "y".repeat(50);
    const out = sanitiseCommitValue(long);
    expect(Array.from(out)).toHaveLength(100);
    expect(out.endsWith("\u{1F98A}")).toBe(true);
    const msg = commitMessage("put", "topics/a.md", { ...info, actor: { ...info.actor, clientInfo: "z".repeat(500) } });
    for (const line of msg.split("\n")) expect(line.length).toBeLessThanOrEqual(130);
    expect(trailerLines(msg)[3]).toBe(`Memory-Client-Info: ${"z".repeat(100)}`);
  });

  it("omits Memory-Client-Info when it sanitises to nothing and labels other empty values", () => {
    const msg = commitMessage("put", "topics/a.md", { tool: "t", actor: { client: "\n\n", user: "", clientInfo: "\r\n" } });
    expect(trailerLines(msg)).toEqual(["Memory-Client: unknown", "Memory-User: unknown", "Memory-Tool: t"]);
  });
});
