// Test helpers for the consolidation tests: build snapshots from short descriptions and fake embedders.
import type { Embedder, Snapshot } from "../../../src/core/types.ts";

export const NOW = new Date("2026-12-09T09:00:00Z");

interface FileSpec {
  /** Fact lines, written exactly as stored. */
  lines: string[];
  updated?: string;
  review_after?: string;
  /** Raw text placed after the facts (e.g. a History section). */
  tail?: string;
}

/** A memory file with frontmatter. Dates default to a recent `updated` so files are not stale unless a test says so. */
export function memoryFile(spec: FileSpec | string[]): string {
  const s: FileSpec = Array.isArray(spec) ? { lines: spec } : spec;
  const fm = ["---", "name: test", "description: A test file.", "aliases: []", "sources: []", `updated: ${s.updated ?? "2026-12-05"}`];
  if (s.review_after) fm.push(`review_after: ${s.review_after}`);
  fm.push("---");
  return `${[...fm, ...s.lines, ...(s.tail ? [s.tail] : [])].join("\n")}\n`;
}

export function snapshot(files: Record<string, FileSpec | string[]>): Snapshot {
  return {
    head: "abc1234def",
    files: Object.entries(files).map(([path, spec]) => ({ path, content: memoryFile(spec), version: "v1" })),
  };
}

/** A fact line with a recent date by default. */
export function fact(text: string, opts: { tag?: string; at?: string; key?: string; extra?: string } = {}): string {
  const meta = [`by:test`, `at:${opts.at ?? "2026-12-01"}`, ...(opts.key ? [`key:${opts.key}`] : []), ...(opts.extra ? [opts.extra] : [])];
  return `- [${opts.tag ?? "stated"}] ${text} <!-- ${meta.join(" ")} -->`;
}

/**
 * A deterministic stand-in for a sentence embedder: a normalised bag of hashed words, where words in
 * the same synonym group share one slot. Lines that use synonyms get nearly equal vectors, like a paraphrase would.
 */
export class FakeEmbedder implements Embedder {
  readonly model = "fake-bag-of-words";
  readonly dimensions = 128;
  calls = 0;
  private readonly slot = new Map<string, string>();
  constructor(synonyms: string[][] = []) {
    for (const group of synonyms) for (const w of group) this.slot.set(w, group[0] ?? w);
  }
  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls++;
    return texts.map((t) => {
      const v = new Float32Array(this.dimensions);
      for (const w of t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
        const word = this.slot.get(w) ?? w;
        let h = 2166136261;
        for (const c of word) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
        v[h % this.dimensions] = (v[h % this.dimensions] ?? 0) + 1;
      }
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}

/** Small seeded generator so "random" tests are repeatable. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
