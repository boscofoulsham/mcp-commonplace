// Helpers shared by every tool module (tools.ts, doc-tools.ts, file-tools.ts). Runtime-agnostic.
import type { z } from "zod";
import { VALID_ROOTS_HINT } from "./paths.ts";
import { LIMITS, MemoryError, type CommitInfo, type StoredFile, type ToolAnnotations, type ToolContext, type ToolDef, type ToolOutput } from "./types.ts";

export const RO: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };

export interface Spec<S extends z.ZodType> {
  name: string;
  title: string;
  description: string;
  schema: S;
  annotations: ToolAnnotations;
  run: (ctx: ToolContext, input: z.output<S>) => Promise<ToolOutput>;
}

export function parseInput<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const result = schema.safeParse(raw ?? {});
  if (result.success) return result.data;
  const issues = result.error.issues
    .slice(0, 5)
    .map((i) => `${i.path.length ? i.path.join(".") : "input"}: ${i.message}`)
    .join("; ");
  throw new MemoryError("INVALID_FORMAT", `Invalid tool input: ${issues}`, {
    hint: "Check the tool's input schema and try again.",
  });
}

export function defineTool<S extends z.ZodType>(spec: Spec<S>): ToolDef {
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    inputSchema: spec.schema,
    annotations: spec.annotations,
    handler: async (ctx, raw) => spec.run(ctx, parseInput(spec.schema, raw)),
  };
}

export function today(ctx: ToolContext): string {
  return ctx.now().toISOString().slice(0, 10);
}

export function commitInfo(tool: string, ctx: ToolContext): CommitInfo {
  return { tool, actor: ctx.actor };
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function errorCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : undefined;
}

export function normalisePrefix(prefix: string | undefined): string | undefined {
  if (!prefix) return undefined;
  if (!/^[a-z0-9][a-z0-9._/-]*$/.test(prefix) || prefix.includes("..") || prefix.includes("//")) {
    throw new MemoryError("INVALID_PATH", `Invalid prefix "${prefix.replace(/[^\x20-\x7e]/g, "?").slice(0, 120)}".`, {
      hint: `A prefix is the start of a memory path, e.g. "areas/" or "projects/snoozly/". ${VALID_ROOTS_HINT}`,
    });
  }
  if (prefix.startsWith("evals")) {
    throw new MemoryError("INVALID_PATH", "evals/ is not available to memory tools.", {
      hint: "Handback and outcome logs are written by log_handback and log_outcome and are not listed or searched.",
    });
  }
  return prefix;
}

export function truncate(text: string, max: number = LIMITS.maxResultChars): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const marker = "\n[truncated: the result was longer than the limit; narrow it with prefix, limit or offset]";
  const cut = text.slice(0, max - marker.length);
  return { text: cut.slice(0, Math.max(cut.lastIndexOf("\n"), 0) || cut.length) + marker, truncated: true };
}

/** Short, content-free description of an indexing error for the server log. */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const first = err.message.split("\n")[0] ?? "";
  return `${err.name}: ${first.slice(0, 200)}`;
}

/** Said by memory_append and memory_save_session about a new line and an older one like it, so that both give one advice. */
export const BOTH_TRUE = "If both are true, do nothing.";

/**
 * Tells the optional vector index about a committed change (content and version null for a delete).
 * The index is a rebuildable cache, so a failure is logged without file content and never fails the write.
 */
export async function notifyWrite(ctx: ToolContext, path: string, saved: StoredFile | null): Promise<void> {
  const deps = ctx.retrieval;
  if (!deps?.onWrite) return;
  try {
    await deps.onWrite({ path, content: saved ? saved.content : null, version: saved ? saved.version : null });
  } catch (err) {
    console.error(`[mcp-commonplace] index update failed for ${path} (${describeError(err)}); search may lag until the next reindex.`);
  }
}
