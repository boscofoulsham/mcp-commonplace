// Commit messages with audit trailers (DESIGN 2.3). Runtime-agnostic: no Workers or Node imports.
//
//   memory: memory_append topics/agent-lessons.md
//
//   Memory-Client: claude-work
//   Memory-User: octocat
//   Memory-Tool: memory_append
//   Memory-Client-Info: Claude Desktop
//
// `git log --grep "Memory-Client: grok"` is the audit trail, so no value may ever add a line.

import type { CommitInfo } from "../core/types.ts";

export type CommitOp = "put" | "create" | "delete";

/** Longest value, in code points, kept in a subject or trailer. */
export const MAX_TRAILER_VALUE = 100;

// C0 and C1 controls (including CR, LF, tab), Unicode line and paragraph separators, and the
// bidirectional and zero-width controls that can make `git log` output misleading.
const UNSAFE = /[\p{Cc}\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/gu;

/** One line, no control characters, whitespace collapsed, at most 100 code points. */
export function sanitiseCommitValue(value: string, fallback = "unknown"): string {
  const flat = String(value).replace(UNSAFE, " ").replace(/\s+/g, " ").trim();
  const capped = Array.from(flat).slice(0, MAX_TRAILER_VALUE).join("").trim();
  return capped.length > 0 ? capped : fallback;
}

/** Commit message for one memory write: a subject, a blank line, then the audit trailers. */
export function commitMessage(op: CommitOp, path: string, info: CommitInfo): string {
  const tool = sanitiseCommitValue(info.tool, op);
  const subject = `memory: ${tool} ${sanitiseCommitValue(path)}`;
  const trailers = [
    `Memory-Client: ${sanitiseCommitValue(info.actor.client)}`,
    `Memory-User: ${sanitiseCommitValue(info.actor.user)}`,
    `Memory-Tool: ${tool}`,
  ];
  if (info.actor.clientInfo !== undefined) {
    const clientInfo = sanitiseCommitValue(info.actor.clientInfo, "");
    if (clientInfo) trailers.push(`Memory-Client-Info: ${clientInfo}`);
  }
  return `${subject}\n\n${trailers.join("\n")}\n`;
}
