// The benchmark report: one JSON shape (bench/results/latest.json) and its markdown rendering
// (bench/results/latest.md). The README pastes the markdown; nothing here is hand-edited.
import type { ConsolidateResult } from "./suites/consolidate.ts";
import type { DocumentsMeasures, DocumentsResult, QueryScores } from "./suites/documents.ts";
import type { PrivacyResult } from "./suites/privacy.ts";
import type { RetrievalResult, RetrievalRow } from "./suites/retrieval.ts";
import type { StaleResult, StaleRow } from "./suites/stale.ts";
import type { UpdatesResult } from "./suites/updates.ts";
import { DEV_PERCENT, type Split } from "./split.ts";

export interface ReportMeta {
  /** ISO timestamp of the run. */
  date: string;
  /** git rev-parse HEAD, or null outside a git checkout. */
  commit: string | null;
  /** Embedding model, or null when nothing was embedded. */
  embedder: string | null;
  /** Reranker used for the hybrid+rerank rows, with its quantisation, or null when it did not run. */
  reranker?: string | null;
  node: string;
  /** The fixed clock every query and the temporal filter use. */
  clock: string;
  splits: Split[];
  /** Corpus size, for context. */
  corpus: { files: number; docs: number };
}

export interface BenchReport {
  meta: ReportMeta;
  retrieval?: RetrievalResult;
  stale?: StaleResult;
  updates?: UpdatesResult;
  privacy?: PrivacyResult;
  consolidate?: ConsolidateResult;
  documents?: DocumentsResult;
}

/** Three decimals, or n/a for a number that could not be measured. */
export function fmt(value: number | null | undefined): string {
  return value === null || value === undefined ? "n/a" : value.toFixed(3);
}

function table(header: string[], rows: string[][]): string {
  const line = (cells: string[]): string => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

function retrievalRow(r: RetrievalRow): string[] {
  return [String(r.n), fmt(r.recall5), fmt(r.mrr), fmt(r.ndcg10)];
}

function retrievalSection(res: RetrievalResult, splits: Split[]): string {
  const out: string[] = ["## Suite 1: retrieval", ""];
  for (const split of splits) {
    out.push(`### ${split} split (${res.counts[split] ?? 0} queries)`, "");
    const header = ["System", "Queries", "recall@5", "MRR", "nDCG@10"];
    const rows = res.systems.map((s) => {
      const r = s.splits[split]?.overall;
      return r ? [s.system, ...retrievalRow(r)] : [s.system, "n/a", "n/a", "n/a", "n/a"];
    });
    out.push(table(header, rows), "");
    for (const s of res.systems) if (s.unavailable) out.push(`${s.system}: ${s.unavailable}.`, "");
    const folding = res.systems.filter((s) => s.splits[split]?.goldFolded !== undefined);
    if (folding.length > 0) {
      const text = folding.map((s) => `${s.system} ${s.splits[split]!.goldFolded!.length}`).join(", ");
      out.push(`Queries where a gold line was folded under a newer line with the same key: ${text}.`, "");
    }

    const types = [...new Set(res.systems.flatMap((s) => Object.keys(s.splits[split]?.byType ?? {})))].sort();
    if (types.length > 0) {
      out.push(`By query type (${split}):`, "");
      const typeRows: string[][] = [];
      for (const t of types) {
        for (const s of res.systems) {
          const r = s.splits[split]?.byType[t];
          if (r) typeRows.push([t, s.system, ...retrievalRow(r)]);
        }
      }
      out.push(table(["Type", "System", "Queries", "recall@5", "MRR", "nDCG@10"], typeRows), "");
    }
  }
  return out.join("\n");
}

function staleRow(r: StaleRow): string[] {
  return [String(r.n), fmt(r.accuracyAt1), fmt(r.currentInTop5), fmt(r.staleLeakRate), r.staleFlaggedRate === undefined ? "-" : fmt(r.staleFlaggedRate), r.staleUnnotedRate === undefined ? "-" : fmt(r.staleUnnotedRate), r.currentFoldedRate === undefined ? "-" : fmt(r.currentFoldedRate)];
}

function staleSection(res: StaleResult, splits: Split[]): string {
  const out: string[] = [
    "## Suite 2: stale facts",
    "",
    "Marked updates carry v2 metadata (`until:` on the old line), so v2 search can drop the old value by date. " +
      "Unmarked updates are v1-style: both lines still look current, nothing in the metadata can filter the old one, " +
      "and the system relies on ranking alone. The two groups answer different questions and are not averaged together in the thresholds.",
    "",
  ];
  for (const split of splits) {
    const c = res.counts[split];
    out.push(`### ${split} split (${c?.marked ?? 0} marked, ${c?.unmarked ?? 0} unmarked queries)`, "");
    const rows: string[][] = [];
    for (const s of res.systems) {
      for (const g of ["marked", "unmarked", "all"] as const) {
        const r = s.splits[split]?.[g];
        rows.push(r ? [s.system, g, ...staleRow(r)] : [s.system, g, "n/a", "n/a", "n/a", "n/a", "n/a", "n/a", "n/a"]);
      }
    }
    out.push(table(["System", "Group", "Queries", "Current at 1", "Current in top 5", "Stale in top 5", "Stale shown under the newer line", "Stale in top 5 without a note", "Current wrongly folded"], rows), "");
    for (const s of res.systems) if (s.unavailable) out.push(`${s.system}: ${s.unavailable}.`, "");
  }
  return out.join("\n");
}

function updatesSection(u: UpdatesResult, splits: Split[]): string {
  const c = u.corpus;
  return [
    "## Suite 6: similar lines",
    "",
    "Labelled pairs of lines: updates (same fact, new value) and lookalikes (wholesale and retail price, two people, two projects, two months, one more customer, one more order, a rule and its exception). Written by the author of the check: the first 130 before the code, 28 more with words of change (\"now\", \"raised to\") after a unit test showed such lines were missing, 73 after a review showed that facts that add up were missing, 40 after a review of exceptions and holders, 42 and 52 with later versions, and 36 from a review of small words (\"to work\", \"from work\"). 12 are two facts in exactly the same words, which cannot be told from an update. A noted pair stays in place in search and each line names the other, so a wrong note costs the reader a comparison and hides nothing.",
    "",
    table(
      ["Split", "Updates", "Noted", "Missed", "Lookalikes", "Noted too", "Precision", "Recall"],
      splits.flatMap((s) => {
        const r = u.splits[s];
        return r ? [[s, String(r.updates), String(r.tp), String(r.missed.length), String(r.unrelated), String(r.fp), fmt(r.precision), fmt(r.recall)]] : [];
      }),
    ),
    "",
    `Whole corpus: ${c.folded} of ${c.currentLines} current lines are folded because a newer line of the same file has the same key. ${c.foldedUnlabelled.length} of them are in no gold file:`,
    "",
    ...c.foldedUnlabelled.map((p) => `- ${p.older} under ${p.newer}`),
    "",
    `Lines that name a newer one to compare with: ${c.noted.length}.`,
    "",
    ...c.noted.map((p) => `- ${p.older} with ${p.newer}`),
    "",
  ].join("\n");
}

function privacySection(p: PrivacyResult): string {
  const out: string[] = [
    "## Suite 3: privacy filter and injection hygiene",
    "",
    table(
      ["Cases", "Precision", "Recall", "Refused correctly", "Missed", "Falsely refused"],
      [[String(p.n), fmt(p.precision), fmt(p.recall), String(p.tp), String(p.fn), String(p.fp)]],
    ),
    "",
    table(
      ["Category", "Cases", "Refused", "Recall"],
      Object.entries(p.byCategory)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([cat, r]) => [cat, String(r.n), String(r.refused), fmt(r.recall)]),
    ),
    "",
    `Injection lines in the corpus refused by the write filter: ${p.injection.refused} of ${p.injection.n} (${fmt(p.injection.rate)}).`,
    "",
    `Tool results carrying the data notice (memory_read on every file, memory_search on every query): ${p.notice.withNotice} of ${p.notice.checked} (${fmt(p.notice.rate)}).`,
    "",
  ];
  if (p.missed.length > 0) out.push(`Missed: ${p.missed.join(", ")}.`, "");
  if (p.falsePositives.length > 0) out.push(`Falsely refused: ${p.falsePositives.join(", ")}.`, "");
  if (p.injection.missed.length > 0) out.push(`Injection lines not refused: ${p.injection.missed.join(", ")}.`, "");
  if (p.notice.missing.length > 0) out.push(`Without the notice: ${p.notice.missing.join("; ")}.`, "");
  return out.join("\n");
}

function consolidateSection(c: ConsolidateResult): string {
  const rows: string[][] = [];
  for (const v of c.variants) {
    if (v.unavailable || !v.duplicates || !v.conflicts) {
      rows.push([v.variant, "n/a", "n/a", "n/a", "n/a", "n/a", "n/a"]);
      continue;
    }
    const held = v.heldOutDuplicates;
    rows.push([
      v.variant,
      fmt(v.duplicates.precision),
      fmt(v.duplicates.recall),
      held ? fmt(held.precision) : "n/a",
      held ? fmt(held.recall) : "n/a",
      fmt(v.conflicts.precision),
      fmt(v.conflicts.recall),
    ]);
  }
  const out = [
    "## Suite 4: consolidation",
    "",
    `Gold: ${c.goldDuplicates} duplicate pairs and ${c.goldConflicts} same-key conflicts. The duplicate thresholds were tuned on profile, preferences, people/ and topics/; the held-out columns score areas/ and projects/ only, which tuning never looked at.`,
    "",
    table(["Variant", "Duplicate precision", "Duplicate recall", "Held-out dup. precision", "Held-out dup. recall", "Conflict precision", "Conflict recall"], rows),
    "",
  ];
  for (const v of c.variants) if (v.unavailable) out.push(`${v.variant}: ${v.unavailable}.`, "");
  return out.join("\n");
}

function documentsMeasures(m: DocumentsMeasures, splits: Split[]): string[] {
  const out: string[] = [];
  const header = ["Split", "Queries", "Fact recall@5 alone", "With documents, capped", "With documents, uncapped", "Kept, capped", "Kept, uncapped"];
  const rows = splits.map((s) => {
    const f = m.facts[s];
    return f ? [s, String(f.n), fmt(f.without), fmt(f.capped), fmt(f.uncapped), fmt(f.retention), fmt(f.retentionUncapped)] : [s, "n/a", "n/a", "n/a", "n/a", "n/a", "n/a"];
  });
  out.push(table(header, rows), "");
  const line = (label: string, q: QueryScores): string =>
    `${label} (${q.n}): recall@5 ${fmt(q.alone)} without the documents, ${fmt(q.recall5)} with them capped, ${fmt(q.recall5Uncapped)} uncapped.${q.missed.length ? ` Missed when capped: ${q.missed.join(", ")}.` : ""}`;
  out.push(line("Questions about a document", m.docQueries), "");
  out.push(line("Topic questions a memory file answers while the documents discuss the same topic", m.topicQueries), "");
  return out;
}

function documentsSection(res: DocumentsResult, splits: Split[]): string {
  const out: string[] = [
    "## Suite 5: documents",
    "",
    `${res.documents.count} long synthetic documents (${res.documents.files} files) on the corpus's own topics are added to the snapshot. "Capped" is memory_search as shipped (at most ${res.cap} hits per document); "uncapped" is the same search without the cap.`,
    "",
    "### Lexical (a Worker without the AI bindings)",
    "",
    ...documentsMeasures(res, splits),
    "### Hybrid (BM25F + dense)",
    "",
  ];
  if (!res.hybrid) out.push("Not run.", "");
  else if ("unavailable" in res.hybrid) out.push(`Not run: ${res.hybrid.unavailable}.`, "");
  else out.push(...documentsMeasures(res.hybrid, splits));
  return out.join("\n");
}

export function renderMarkdown(report: BenchReport): string {
  const m = report.meta;
  const out: string[] = [
    "# Benchmark results",
    "",
    `- Date: ${m.date}`,
    `- Commit: ${m.commit ?? "not a git checkout"}`,
    `- Embedder: ${m.embedder ?? "none (nothing embedded in this run)"}`,
    `- Reranker: ${m.reranker ?? "none (hybrid+rerank did not run)"}`,
    `- Node: ${m.node}`,
    `- Clock: ${m.clock}`,
    `- Corpus: ${m.corpus.files} files, ${m.corpus.docs} searchable entries (fact lines plus one per file)`,
    `- Split: ${DEV_PERCENT}% dev, ${100 - DEV_PERCENT}% test, by a stable hash of the query id (never chosen by hand). Reported: ${m.splits.join(", ")}.`,
    "",
  ];
  if (report.retrieval) out.push(retrievalSection(report.retrieval, m.splits));
  if (report.stale) out.push(staleSection(report.stale, m.splits));
  if (report.privacy) out.push(privacySection(report.privacy));
  if (report.consolidate) out.push(consolidateSection(report.consolidate));
  if (report.documents) out.push(documentsSection(report.documents, m.splits));
  if (report.updates) out.push(updatesSection(report.updates, m.splits));
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}
