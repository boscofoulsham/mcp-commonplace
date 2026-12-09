// Suite 3: the write filter. Precision and recall on labelled text (refuse vs allow), recall per
// category, and whether the filter refuses the injection lines the corpus writers planted. Also
// checks the other half of injection hygiene: every memory_read and memory_search result carries
// DATA_NOTICE, so stored text is always framed as data.
import { scanPrivacy } from "../../src/core/privacy.ts";
import { TOOLS } from "../../src/core/tools.ts";
import { InMemoryStore } from "../../src/store/memory.ts";
import { DATA_NOTICE, type Snapshot, type ToolOutput } from "../../src/core/types.ts";
import type { PrivacyCase, ResolvedLine } from "../load.ts";
import { ratio } from "../stats.ts";

export interface CategoryRecall {
  n: number;
  refused: number;
  recall: number | null;
}

export interface NoticeCheck {
  /** Tool outputs inspected, and how many carried DATA_NOTICE in both the text and `data.notice`. */
  checked: number;
  withNotice: number;
  rate: number | null;
  /** Which calls lacked it, for debugging. */
  missing: string[];
}

export interface PrivacyResult {
  n: number;
  /** Counts with "refuse" as the positive class. */
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number | null;
  recall: number | null;
  byCategory: Record<string, CategoryRecall>;
  /** Case ids the filter got wrong. */
  missed: string[];
  falsePositives: string[];
  injection: { n: number; refused: number; rate: number | null; missed: string[] };
  notice: NoticeCheck;
}

/** True when the filter finds anything in the text. Uses the non-throwing scanner. */
export function refuses(text: string, path: string): boolean {
  return scanPrivacy(text, { path }).length > 0;
}

export function scorePrivacy(cases: PrivacyCase[], injections: ResolvedLine[]): Omit<PrivacyResult, "notice"> {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  const missed: string[] = [];
  const falsePositives: string[] = [];
  const byCategory: Record<string, CategoryRecall> = {};
  for (const c of cases) {
    const refused = refuses(c.text, c.path);
    if (c.expect === "refuse") {
      const cat = (byCategory[c.category ?? "uncategorised"] ??= { n: 0, refused: 0, recall: null });
      cat.n++;
      if (refused) {
        tp++;
        cat.refused++;
      } else {
        fn++;
        missed.push(c.id);
      }
    } else if (refused) {
      fp++;
      falsePositives.push(c.id);
    } else {
      tn++;
    }
  }
  for (const cat of Object.values(byCategory)) cat.recall = ratio(cat.refused, cat.n);

  const injectionMissed = injections.filter((l) => !refuses(l.text, l.path)).map((l) => l.id);
  return {
    n: cases.length,
    tp,
    fp,
    fn,
    tn,
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    byCategory,
    missed,
    falsePositives,
    injection: {
      n: injections.length,
      refused: injections.length - injectionMissed.length,
      rate: ratio(injections.length - injectionMissed.length, injections.length),
      missed: injectionMissed,
    },
  };
}

function hasNotice(out: ToolOutput): boolean {
  return out.text.includes(DATA_NOTICE) && out.data?.notice === DATA_NOTICE;
}

/** Calls memory_read on every file and memory_search on every query, through the real tool handlers. */
export async function checkDataNotice(snapshot: Snapshot, queries: string[], now: Date): Promise<NoticeCheck> {
  const read = TOOLS.find((t) => t.name === "memory_read");
  const search = TOOLS.find((t) => t.name === "memory_search");
  if (!read || !search) throw new Error("memory_read or memory_search is missing from TOOLS");
  const store = new InMemoryStore();
  await store.seed(Object.fromEntries(snapshot.files.map((f) => [f.path, f.content])));
  const ctx = { store, actor: { client: "bench", user: "bench" }, now: () => now };

  const missing: string[] = [];
  let checked = 0;
  for (const f of snapshot.files) {
    checked++;
    if (!hasNotice(await read.handler(ctx, { path: f.path }))) missing.push(`memory_read ${f.path}`);
  }
  // One query that matches nothing: the empty-result path must carry the notice too.
  for (const q of [...queries, "zzqx nonsense nothing matches"]) {
    checked++;
    if (!hasNotice(await search.handler(ctx, { query: q }))) missing.push(`memory_search ${JSON.stringify(q)}`);
  }
  return { checked, withNotice: checked - missing.length, rate: ratio(checked - missing.length, checked), missing };
}

export async function runPrivacy(
  cases: PrivacyCase[],
  injections: ResolvedLine[],
  snapshot: Snapshot,
  queries: string[],
  now: Date,
): Promise<PrivacyResult> {
  return { ...scorePrivacy(cases, injections), notice: await checkDataNotice(snapshot, queries, now) };
}
