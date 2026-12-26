// Finds the stored lines closest to a fact, and the closest pairs in the whole memory. This only ranks: a line is close
// when it shares words, and a word counts for more the fewer lines have it. It cannot say whether two lines disagree,
// repeat each other or are both true; the calling agent reads them and judges (docs/v3-contracts.md, contract D).
import { tokenise } from "../search.ts";
import type { StoredLine } from "./view.ts";

/** A line in the fact's own file counts for this much more, so that it comes before an equally close one elsewhere. */
const SAME_FILE = 1.25;
/** Numbers rarely make two lines alike, and an update has another number anyway. */
const NUMBER_WEIGHT = 0.3;
/** For pairs, a word in more lines than this is skipped: it says little, and following it costs the most time. */
const COMMON = 150;

interface Entry {
  line: StoredLine;
  words: string[];
}

export class SimilarLines {
  private readonly entries: Entry[] = [];
  private readonly postings = new Map<string, number[]>();

  constructor(lines: Iterable<StoredLine>) {
    for (const line of lines) {
      const words = wordsOf(line.fact.text);
      const at = this.entries.push({ line, words }) - 1;
      for (const w of words) {
        const list = this.postings.get(w);
        if (list) list.push(at);
        else this.postings.set(w, [at]);
      }
    }
  }

  private weight(word: string): number {
    const n = this.postings.get(word)?.length ?? 0;
    return Math.log(1 + (this.entries.length + 1) / (n + 0.5)) * (/^\d+$/.test(word) ? NUMBER_WEIGHT : 1);
  }

  /** The lines closest to a text, the closest first; `path` is the file the text goes in. */
  closest(text: string, path: string | null, limit: number): StoredLine[] {
    const scores = new Map<number, number>();
    for (const w of wordsOf(text)) {
      const weight = this.weight(w);
      for (const at of this.postings.get(w) ?? []) scores.set(at, (scores.get(at) ?? 0) + weight);
    }
    return [...scores]
      .map(([at, shared]) => {
        const { line, words } = this.entries[at]!;
        const size = words.reduce((sum, w) => sum + this.weight(w), 0);
        return { line, at, score: (shared / Math.sqrt(size)) * (line.path === path ? SAME_FILE : 1) };
      })
      .sort((a, b) => b.score - a.score || a.at - b.at)
      .slice(0, limit)
      .map((x) => x.line);
  }

  /** Pairs of lines at least this alike, from 0 (nothing shared) to 1 (the same words), the most alike first. */
  pairs(atLeast: number): Array<{ a: StoredLine; b: StoredLine; score: number }> {
    const weights = new Map([...this.postings].filter(([, list]) => list.length <= COMMON).map(([w]) => [w, this.weight(w)]));
    const sizes = this.entries.map((e) => e.words.reduce((sum, w) => sum + (weights.get(w) ?? 0), 0));
    const out: Array<{ a: StoredLine; b: StoredLine; score: number }> = [];
    this.entries.forEach((e, i) => {
      const shared = new Map<number, number>();
      for (const w of e.words) {
        const weight = weights.get(w);
        if (weight !== undefined) for (const j of this.postings.get(w)!) if (j > i) shared.set(j, (shared.get(j) ?? 0) + weight);
      }
      for (const [j, sum] of shared) {
        const score = sum / Math.sqrt(sizes[i]! * sizes[j]!);
        if (score >= atLeast) out.push({ a: e.line, b: this.entries[j]!.line, score });
      }
    });
    return out.sort((x, y) => y.score - x.score);
  }
}

const wordsOf = (text: string): string[] => [...new Set(tokenise(text.replace(/[\u2018\u2019]/g, "'")))];
