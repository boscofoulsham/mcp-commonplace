// Suite 5: documents. Saved documents must be findable without pushing memory facts out of search.
// Three long synthetic documents on the corpus's own topics (bench/documents.ts) are added to the
// snapshot. The retrieval queries are run before and after, and the planted document queries check the
// documents are found. Each is run with memory_search's per-document cap (MAX_HITS_PER_ENTRY) and without
// it, to show what the cap does. Lexical search (what a Worker without the AI bindings serves) needs no
// model and always runs; hybrid runs too when the bench has an embedder (the documents embedded with it).
import { searchMemory } from "../../src/core/retrieval/index.ts";
import { recallAtK } from "../../src/core/retrieval/metrics.ts";
import { MAX_HITS_PER_ENTRY } from "../../src/core/tools.ts";
import type { RetrievalDeps, Snapshot } from "../../src/core/types.ts";
import type { RetrievalCase } from "../load.ts";
import type { Split } from "../split.ts";
import { mean } from "../stats.ts";

/**
 * A question about one document ("document": its folder, e.g. "docs/wellway-buyer-call"), or a topic question
 * that a memory file answers and the documents talk about at length ("fact_path": that file).
 */
export type DocumentQuery = { id: string; query: string; document: string } | { id: string; query: string; fact_path: string };

export interface FactRecall {
  n: number;
  /** Fact corpus alone. */
  without: number | null;
  /** With the documents, capped as memory_search caps them. */
  capped: number | null;
  /** With the documents and no cap. */
  uncapped: number | null;
  /** capped / without: the share of fact recall@5 kept once documents are saved. */
  retention: number | null;
  retentionUncapped: number | null;
}

export interface QueryScores {
  n: number;
  /** Without the documents (a document question then scores 0). */
  alone: number | null;
  recall5: number | null;
  recall5Uncapped: number | null;
  /** Ids missed with the cap. */
  missed: string[];
}

export interface DocumentsMeasures {
  facts: Partial<Record<Split, FactRecall>>;
  docQueries: QueryScores;
  /** Topic questions: is a line of the memory file that answers it in the top 5? */
  topicQueries: QueryScores;
}

export interface DocumentsResult extends DocumentsMeasures {
  cap: number;
  documents: { count: number; files: number };
  /** The same measures with hybrid search, when the bench had an embedder; otherwise why not. */
  hybrid?: DocumentsMeasures | { unavailable: string };
}

const DEPTH = 10;

async function ids(snapshot: Snapshot, text: string, asOf: string | undefined, now: Date, cap: number | undefined, deps?: RetrievalDeps): Promise<string[]> {
  const out = await searchMemory(snapshot, { text, ...(asOf ? { asOf } : {}), limit: DEPTH, now }, deps, {
    mode: deps ? "hybrid" : "lexical",
    ...(cap !== undefined ? { maxPerEntry: cap } : {}),
  });
  if (deps && out.mode !== "hybrid") throw new Error(`hybrid search fell back to ${out.mode}: ${out.degraded ?? "no reason"}`);
  return out.results.map((r) => r.doc.id);
}

function ratio(a: number | null, b: number | null): number | null {
  return a === null || b === null || b === 0 ? null : a / b;
}

export async function runDocuments(
  snapshot: Snapshot,
  documentFiles: Snapshot["files"],
  cases: RetrievalCase[],
  docQueries: DocumentQuery[],
  splits: Split[],
  now: Date,
  /**
   * For hybrid: `alone`, an index of the fact lines only (the "without documents" searches), and `withDocs`, one
   * that also holds the documents' passages. Absent means lexical only.
   */
  hybrid?: { alone: RetrievalDeps; withDocs: RetrievalDeps } | { unavailable: string },
): Promise<DocumentsResult> {
  const withDocs: Snapshot = { head: `${snapshot.head}+documents`, files: [...snapshot.files, ...documentFiles] };
  const dirs = new Set(documentFiles.map((f) => f.path.split("/").slice(0, 2).join("/")));
  const measure = (deps?: { alone: RetrievalDeps; withDocs: RetrievalDeps }): Promise<DocumentsMeasures> =>
    measureAll(snapshot, withDocs, cases, docQueries, splits, now, deps);
  return {
    cap: MAX_HITS_PER_ENTRY,
    documents: { count: dirs.size, files: documentFiles.length },
    ...(await measure()),
    ...(hybrid === undefined ? {} : { hybrid: "unavailable" in hybrid ? hybrid : await measure(hybrid) }),
  };
}

async function measureAll(
  snapshot: Snapshot,
  withDocs: Snapshot,
  cases: RetrievalCase[],
  docQueries: DocumentQuery[],
  splits: Split[],
  now: Date,
  deps: { alone: RetrievalDeps; withDocs: RetrievalDeps } | undefined,
): Promise<DocumentsMeasures> {
  const facts: Partial<Record<Split, FactRecall>> = {};
  for (const split of splits) {
    const selected = cases.filter((c) => c.split === split);
    const without: number[] = [];
    const capped: number[] = [];
    const uncapped: number[] = [];
    for (const c of selected) {
      without.push(recallAtK(await ids(snapshot, c.query, c.asOf, now, MAX_HITS_PER_ENTRY, deps?.alone), c.gold, 5));
      capped.push(recallAtK(await ids(withDocs, c.query, c.asOf, now, MAX_HITS_PER_ENTRY, deps?.withDocs), c.gold, 5));
      uncapped.push(recallAtK(await ids(withDocs, c.query, c.asOf, now, undefined, deps?.withDocs), c.gold, 5));
    }
    const w = mean(without);
    const cp = mean(capped);
    const un = mean(uncapped);
    facts[split] = { n: selected.length, without: w, capped: cp, uncapped: un, retention: ratio(cp, w), retentionUncapped: ratio(un, w) };
  }

  const inTop5 = async (q: DocumentQuery, cap: number | undefined, alone = false): Promise<number> => {
    const prefix = "document" in q ? `${q.document}/` : `${q.fact_path}#`;
    const found = alone ? await ids(snapshot, q.query, undefined, now, cap, deps?.alone) : await ids(withDocs, q.query, undefined, now, cap, deps?.withDocs);
    return found.slice(0, 5).some((id) => id.startsWith(prefix)) ? 1 : 0;
  };
  const score = async (qs: DocumentQuery[]): Promise<QueryScores> => {
    const alone: number[] = [];
    const hits: number[] = [];
    const hitsUncapped: number[] = [];
    const missed: string[] = [];
    for (const q of qs) {
      const h = await inTop5(q, MAX_HITS_PER_ENTRY);
      hits.push(h);
      if (h === 0) missed.push(q.id);
      hitsUncapped.push(await inTop5(q, undefined));
      alone.push(await inTop5(q, MAX_HITS_PER_ENTRY, true));
    }
    return { n: qs.length, alone: mean(alone), recall5: mean(hits), recall5Uncapped: mean(hitsUncapped), missed };
  };
  return {
    facts,
    docQueries: await score(docQueries.filter((q) => "document" in q)),
    topicQueries: await score(docQueries.filter((q) => "fact_path" in q)),
  };
}
