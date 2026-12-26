// Scorer for the memory_brief dev tasks: which needed facts an agent's opening context holds, which
// outdated facts it shows as if they were current, and what it costs in tokens. It reads only the
// text an agent would read, so the brief and the v2 way of working are scored the same way.
import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { RetrievalDoc } from "../../src/core/types.ts";
import { BenchDataError } from "../load.ts";

const Ref = z.strictObject({ path: z.string().min(1), contains: z.string().min(8) });

export const DevTaskSchema = z.strictObject({
  id: z.string().min(1),
  task: z.string().min(1),
  also: z.array(z.string().min(1)).optional(),
  needed: z.array(Ref).min(1),
  stale: z.array(Ref),
});

export type DevTask = z.output<typeof DevTaskSchema>;

/** Loads the tasks and checks that every label names exactly one line of the corpus. */
export async function loadDevTasks(file: string, docs: RetrievalDoc[]): Promise<DevTask[]> {
  const tasks = z.array(DevTaskSchema).parse(JSON.parse(await readFile(file, "utf8")));
  for (const t of tasks) {
    for (const ref of [...t.needed, ...t.stale]) {
      const hits = docs.filter((d) => !d.fileLevel && d.path === ref.path && d.text.includes(ref.contains));
      if (hits.length !== 1) throw new BenchDataError(`${t.id}: "${ref.contains}" matches ${hits.length} lines of ${ref.path}, expected 1`);
    }
  }
  return tasks;
}

export interface TaskScore {
  id: string;
  found: number;
  needed: number;
  missing: string[];
  /** Outdated facts with nothing on the line to say so, and how many carry a mark. */
  staleShown: string[];
  staleMarked: number;
  stale: number;
  tokens: number;
}

/**
 * A line that says itself that its value is or may be old: memory_read's marker on a line that is not
 * current, the older value of a check_first pair, the brief's guess that a newer line replaces it, and the line that
 * memory_search quotes as the older one of a pair.
 */
const MARKED_OLD = /\[not current on |^\s*- older: |, may be replaced by \S+(?: \*)?\]$|^ {3}(?:similar line, older|older line with the same key)/;
/** memory_search writes its notes below the result they are about. */
const NOTE = /^ {3}(?:similar|older) line/;

function markedOld(lines: string[], i: number): boolean {
  if (MARKED_OLD.test(lines[i]!)) return true;
  for (let n = i + 1; n < lines.length && NOTE.test(lines[n]!); n++) if (lines[n]!.startsWith("   similar line, newer")) return true;
  return false;
}

export function scoreText(task: DevTask, text: string): TaskScore {
  const lines = text.split("\n");
  const missing = task.needed.filter((r) => !lines.some((l) => l.includes(r.contains))).map((r) => r.contains);
  const shown = task.stale.filter((r) => lines.some((l) => l.includes(r.contains)));
  const staleShown = shown.filter((r) => lines.some((l, i) => l.includes(r.contains) && !markedOld(lines, i))).map((r) => r.contains);
  return {
    id: task.id,
    found: task.needed.length - missing.length,
    needed: task.needed.length,
    missing,
    staleShown,
    staleMarked: shown.length - staleShown.length,
    stale: task.stale.length,
    tokens: Math.ceil(text.length / 4),
  };
}

export function totals(scores: TaskScore[]): { recall: number; staleShown: number; staleMarked: number; meanTokens: number } {
  const sum = (f: (s: TaskScore) => number): number => scores.reduce((n, s) => n + f(s), 0);
  return {
    // Mean of per-task recall, so a task with many labels does not outweigh the others.
    recall: sum((s) => s.found / s.needed) / scores.length,
    staleShown: sum((s) => s.staleShown.length),
    staleMarked: sum((s) => s.staleMarked),
    meanTokens: sum((s) => s.tokens) / scores.length,
  };
}
