// A deterministic bag-of-words embedder for the bench tests: the real model run is the benchmark
// itself. Words hash into 64 buckets, so texts that share words are close in cosine similarity.
import { fnv1a } from "../bench/split.ts";
import type { EmbedKind, Embedder } from "../src/core/types.ts";

export class FakeEmbedder implements Embedder {
  readonly model = "fake/bag-of-words-64";
  readonly dimensions = 64;

  async embed(texts: string[], _kind: EmbedKind): Promise<Float32Array[]> {
    return texts.map((t) => {
      const v = new Float32Array(this.dimensions);
      for (const w of t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) v[fnv1a(w) % this.dimensions]! += 1;
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}
