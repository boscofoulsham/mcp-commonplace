// Suite 6: unmarked updates. How well gradeUpdate tells "maybe a new value for the same fact" from "two facts
// that look alike", on labelled pairs (queries/update-pairs.jsonl), and what it finds in the whole corpus.
//
// The corpus has no label for every pair, so pairs that no gold file knows are listed for a person to judge, never
// counted as right or wrong. The pairs were written by the author of the check: the first 130 before the
// code, 28 more ("cue-" ids) after a unit test showed that no lookalike had a word of change in it, 73 ("add-",
// "add2-") after a review showed that none was about facts that add up, 40 ("exc-", "own-", "fam-", "dif-") after
// another about exceptions and two holders, 42 ("new-") once the graded check was written, 36 ("raw-") from a review of
// differences in small words, and 52 ("last-") once every word was compared. The 12 "last-same-" pairs are two facts in
// exactly the same words: nothing in the text tells them from an update.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { filterCorpus, findUpdates, gradeUpdate, type UpdateLine } from "../../src/core/retrieval/index.ts";
import { parseJsonl, type BenchData } from "../load.ts";
import { splitOf, type Split } from "../split.ts";
import { pairKey, setPrecisionRecall, type PrecisionRecall } from "../stats.ts";

const PairSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.string().min(1),
  older: z.string().min(1),
  newer: z.string().min(1),
  update: z.boolean(),
});
export type UpdatePair = z.infer<typeof PairSchema>;

/** A pair is noted when it is graded "check". The pairs have no keys, so none can be folded. */
export interface UpdatesSplitResult extends PrecisionRecall {
  updates: number;
  unrelated: number;
  /** Ids of unrelated pairs that are noted. */
  falseAlarms: string[];
  /** Ids of updates that are not. */
  missed: string[];
}

export interface UpdatesResult {
  splits: Partial<Record<Split, UpdatesSplitResult>>;
  corpus: {
    currentLines: number;
    /** Lines folded because a newer line of the same file has the same key. */
    folded: number;
    /** Those that neither the stale nor the conflict gold labels name, for a person to judge. */
    foldedUnlabelled: { older: string; newer: string }[];
    /** Lines that name a newer one to compare with. */
    noted: { older: string; newer: string }[];
  };
}

/** Both lines in one file with no heading, so the text alone decides. */
const line = (text: string): UpdateLine => ({ text, tag: "stated", path: "areas/pairs.md", fileName: "pairs" });

export function scorePairs(pairs: UpdatePair[]): UpdatesSplitResult {
  const noted = pairs.filter((p) => gradeUpdate(line(p.older), line(p.newer)) !== undefined);
  const gold = pairs.filter((p) => p.update);
  return {
    ...setPrecisionRecall(noted.map((p) => p.id), gold.map((p) => p.id)),
    updates: gold.length,
    unrelated: pairs.length - gold.length,
    falseAlarms: noted.filter((p) => !p.update).map((p) => p.id),
    missed: gold.filter((p) => !noted.includes(p)).map((p) => p.id),
  };
}

export async function runUpdates(root: string, data: BenchData, now: Date, splits: Split[]): Promise<UpdatesResult> {
  const file = "update-pairs.jsonl";
  const pairs = parseJsonl(file, await readFile(join(root, "queries", file), "utf8"), PairSchema);
  const bySplit: UpdatesResult["splits"] = {};
  for (const s of splits) bySplit[s] = scorePairs(pairs.filter((p) => splitOf(p.id) === s));

  const current = filterCorpus(data.docs, { now });
  const { sameKey, newer } = findUpdates(current);
  const list = (m: Map<string, { id: string }>) => [...m].map(([older, to]) => ({ older, newer: to.id }));
  const known = new Set<string>();
  for (const c of data.stale) for (const s of c.stale) known.add(pairKey(s, c.current));
  for (const c of data.consolidate.conflicts) for (const a of c.ids) for (const b of c.ids) if (a !== b) known.add(pairKey(a, b));
  return {
    splits: bySplit,
    corpus: {
      currentLines: current.filter((d) => !d.fileLevel).length,
      folded: sameKey.size,
      foldedUnlabelled: list(sameKey).filter((p) => !known.has(pairKey(p.older, p.newer))),
      noted: list(newer),
    },
  };
}
