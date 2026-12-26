// Suite 5: unmarked updates. How well gradeUpdate tells "a new value for the same fact" from "two facts that
// look alike", on labelled pairs (queries/update-pairs.jsonl), and what it flags in the whole corpus.
//
// The corpus has no label for every pair, so flagged pairs that no gold file knows are listed for a person to
// judge, never counted as right or wrong. The pairs were written by the author of the check: the first 130 before the
// code, 28 more ("cue-" ids) after a unit test showed that no lookalike had a word of change in it, 73 ("add-",
// "add2-") after a review showed that none was about facts that add up, 40 ("exc-", "own-", "fam-", "dif-") after
// another about exceptions and two holders, 42 ("new-") once the graded check was written, 36 ("raw-") from a review of
// differences in small words, and 52 ("last-") once every word was compared. The 12 "last-same-" pairs are two facts in
// exactly the same words: nothing in the text tells them from an update, so some are folded and count as false alarms.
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

/** Precision and recall count "new_value" only, the grade that folds a line. */
export interface UpdatesSplitResult extends PrecisionRecall {
  updates: number;
  unrelated: number;
  /** Ids of unrelated pairs graded "new_value". */
  falseAlarms: string[];
  /** Ids graded "check": left to the calling agent. */
  updatesToCheck: string[];
  unrelatedToCheck: string[];
  /** Updates with no grade at all. */
  missed: string[];
}

export interface UpdatesResult {
  splits: Partial<Record<Split, UpdatesSplitResult>>;
  corpus: {
    currentLines: number;
    flagged: number;
    /** Lines that name a newer one to compare with. */
    toCheck: { older: string; newer: string }[];
    /** Flagged pairs that the stale or conflict gold labels name. */
    known: number;
    /** The rest, for a person to judge. */
    unlabelled: { older: string; newer: string }[];
  };
}

/** Both lines in one file with no heading, so the text alone decides. */
const line = (text: string): UpdateLine => ({ text, tag: "stated", path: "areas/pairs.md", fileName: "pairs" });

export function scorePairs(pairs: UpdatePair[]): UpdatesSplitResult {
  const graded = pairs.map((p) => ({ ...p, grade: gradeUpdate(line(p.older), line(p.newer)) }));
  const flagged = graded.filter((p) => p.grade === "new_value");
  const toCheck = graded.filter((p) => p.grade === "check");
  const gold = pairs.filter((p) => p.update);
  return {
    ...setPrecisionRecall(flagged.map((p) => p.id), gold.map((p) => p.id)),
    updates: gold.length,
    unrelated: pairs.length - gold.length,
    falseAlarms: flagged.filter((p) => !p.update).map((p) => p.id),
    updatesToCheck: toCheck.filter((p) => p.update).map((p) => p.id),
    unrelatedToCheck: toCheck.filter((p) => !p.update).map((p) => p.id),
    missed: graded.filter((p) => p.update && !p.grade).map((p) => p.id),
  };
}

export async function runUpdates(root: string, data: BenchData, now: Date, splits: Split[]): Promise<UpdatesResult> {
  const file = "update-pairs.jsonl";
  const pairs = parseJsonl(file, await readFile(join(root, "queries", file), "utf8"), PairSchema);
  const bySplit: UpdatesResult["splits"] = {};
  for (const s of splits) bySplit[s] = scorePairs(pairs.filter((p) => splitOf(p.id) === s));

  const current = filterCorpus(data.docs, { now });
  const { outdated, compare } = findUpdates(current);
  const known = new Set<string>();
  for (const c of data.stale) for (const s of c.stale) known.add(pairKey(s, c.current));
  for (const c of data.consolidate.conflicts) for (const a of c.ids) for (const b of c.ids) if (a !== b) known.add(pairKey(a, b));
  const unlabelled = [...outdated].filter(([older, newer]) => !known.has(pairKey(older, newer.id))).map(([older, newer]) => ({ older, newer: newer.id }));
  return {
    splits: bySplit,
    corpus: { currentLines: current.filter((d) => !d.fileLevel).length, flagged: outdated.size, toCheck: [...compare].map(([older, newer]) => ({ older, newer: newer.id })), known: outdated.size - unlabelled.length, unlabelled },
  };
}
