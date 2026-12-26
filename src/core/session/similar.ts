// Finds the stored lines closest to a fact, and the closest pairs in the whole memory. This only ranks: a line is close
// when it shares words, and a word counts for more the fewer lines have it. It cannot say whether two lines disagree,
// repeat each other or are both true; the calling agent reads them and judges (docs/v3-contracts.md, contract D).
import { tokenise } from "../search.ts";
import type { FactLine } from "../types.ts";
import type { StoredLine } from "./view.ts";

/** A line in the fact's own file counts for this much more, so that it comes before an equally close one elsewhere. */
const SAME_FILE = 1.25;
/**
 * Lines less alike than this are not shown, from 0 (nothing shared) to 1 (the same words). Without a floor a fact about
 * something new came back with 3 lines that share only everyday words, each with a call that would close it. A line in
 * another file has to be closer, because fewer updates are about one. Measured, see docs/session-saving.md.
 */
const FLOOR = { sameFile: 0.2, otherFile: 0.3 };
/** Numbers rarely make two lines alike, and an update has another number anyway. */
const NUMBER_WEIGHT = 0.3;
/** For pairs, a word in more lines than this is skipped: it says little, and following it costs the most time. */
const COMMON = 150;

interface Entry {
  line: StoredLine;
  words: string[];
}

/** The words of a stored line, kept as long as its file's facts are (see readFile in view.ts). */
const lineWords = new WeakMap<FactLine, string[]>();

function wordsOfLine(line: StoredLine): string[] {
  let words = lineWords.get(line.fact);
  if (!words) lineWords.set(line.fact, (words = wordsOf(line.sentence)));
  return words;
}

export class SimilarLines {
  private readonly entries: Entry[] = [];
  private readonly postings = new Map<string, number[]>();
  // Both filled as asked for: the index never changes once it is built.
  private readonly weights = new Map<string, number>();
  private readonly sizes: number[] = [];

  constructor(lines: Iterable<StoredLine>) {
    for (const line of lines) {
      const words = wordsOfLine(line);
      const at = this.entries.push({ line, words }) - 1;
      for (const w of words) {
        const list = this.postings.get(w);
        if (list) list.push(at);
        else this.postings.set(w, [at]);
      }
    }
  }

  private weight(word: string): number {
    let w = this.weights.get(word);
    if (w === undefined) {
      const n = this.postings.get(word)?.length ?? 0;
      w = Math.log(1 + (this.entries.length + 1) / (n + 0.5)) * (/^\d+$/.test(word) ? NUMBER_WEIGHT : 1);
      this.weights.set(word, w);
    }
    return w;
  }

  /** The lines closest to a text and close enough (see FLOOR), the closest first; `path` is the file the text goes in. */
  closest(text: string, path: string | null, limit: number): StoredLine[] {
    const scores = new Map<number, number>();
    let own = 0;
    for (const w of wordsOf(text)) {
      const weight = this.weight(w);
      own += weight;
      for (const at of this.postings.get(w) ?? []) scores.set(at, (scores.get(at) ?? 0) + weight);
    }
    return [...scores]
      .flatMap(([at, shared]) => {
        const { line, words } = this.entries[at]!;
        const size = (this.sizes[at] ??= words.reduce((sum, w) => sum + this.weight(w), 0));
        const alike = shared / Math.sqrt(own * size);
        const here = line.path === path;
        return alike < (here ? FLOOR.sameFile : FLOOR.otherFile) ? [] : [{ line, at, score: alike * (here ? SAME_FILE : 1) }];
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
    // What each later line shares with this one, in an array that is wiped after every line. Weights are above 0, so 0 means nothing yet.
    const shared = new Float64Array(this.entries.length);
    const met: number[] = [];
    this.entries.forEach((e, i) => {
      for (const w of e.words) {
        const weight = weights.get(w);
        if (weight === undefined) continue;
        const list = this.postings.get(w)!;
        let at = list.length;
        while (at > 0 && list[at - 1]! > i) at--;
        for (; at < list.length; at++) {
          const j = list[at]!;
          if (shared[j] === 0) met.push(j);
          shared[j]! += weight;
        }
      }
      for (const j of met) {
        const score = shared[j]! / Math.sqrt(sizes[i]! * sizes[j]!);
        if (score >= atLeast) out.push({ a: e.line, b: this.entries[j]!.line, score });
        shared[j] = 0;
      }
      met.length = 0;
    });
    return out.sort((x, y) => y.score - x.score);
  }
}

const wordsOf = (text: string): string[] => [...new Set(tokenise(text.replace(/[\u2018\u2019]/g, "'")))];
