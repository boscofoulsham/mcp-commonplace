// The benchmark report: one JSON shape (bench/results/latest.json) and its markdown rendering
// (bench/results/latest.md). The README pastes the markdown; nothing here is hand-edited.
import type { ConsolidateResult } from "./suites/consolidate.ts";
import type { IngestResult, IngestScore } from "./suites/ingest.ts";
import type { PrivacyResult } from "./suites/privacy.ts";
import type { RetrievalResult, RetrievalRow } from "./suites/retrieval.ts";
import type { StaleResult, StaleRow } from "./suites/stale.ts";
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
  privacy?: PrivacyResult;
  consolidate?: ConsolidateResult;
  ingest?: IngestResult;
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
  return [String(r.n), fmt(r.accuracyAt1), fmt(r.currentInTop5), fmt(r.staleLeakRate)];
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
        rows.push(r ? [s.system, g, ...staleRow(r)] : [s.system, g, "n/a", "n/a", "n/a", "n/a"]);
      }
    }
    out.push(table(["System", "Group", "Queries", "Current at 1", "Current in top 5", "Stale in top 5"], rows), "");
    for (const s of res.systems) if (s.unavailable) out.push(`${s.system}: ${s.unavailable}.`, "");
  }
  return out.join("\n");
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

function ingestSection(r: IngestResult, splits: Split[]): string {
  const out = [
    "## Suite 5: ingest",
    "",
    "Each fictional note is run through `ingestNote` against the corpus at the bench clock. A gold fact is found when a candidate holds all its key words. A candidate that matches no gold fact, or that is made from a span labelled as not a fact, is a false positive. Classification and provenance are scored over found facts. Wrong supersedes are proposed supersedes that close a line other than the gold line of a gold update fact their candidate matches. Junk appends are proposed appends that match no gold fact. Traps sprung counts memory lines the note must not close that a proposed supersede did close. Effective-from accuracy is the share of found gold facts with an effective date whose proposed line carries that `from:` date. Overwrite violations count edits that delete a line or change a fact other than by superseding it. The held-out test notes are the ones whose file name starts with the prefix in `bench/ingest/splits.json` (`t2-` if the file is absent); every other note is dev.",
    "",
  ];
  const cell = (s: IngestScore): string[] => [
    String(s.files),
    String(s.goldFacts),
    fmt(s.extraction.precision),
    fmt(s.extraction.recall),
    `${s.negatives.leaked}/${s.negatives.total}`,
    fmt(s.classification.accuracy),
    fmt(s.provenance.accuracy),
    `${s.wrongSupersedes.wrong}/${s.wrongSupersedes.proposed}`,
    `${s.junkAppends.junk}/${s.junkAppends.proposed}`,
    `${s.traps.sprung}/${s.traps.total}`,
    fmt(s.effectiveFrom.accuracy),
    String(s.invariant.violations.length),
  ];
  const rows: string[][] = [];
  for (const v of r.variants) {
    for (const sp of splits) {
      const s = v.splits[sp];
      rows.push(s ? [v.variant, sp, ...cell(s)] : [v.variant, sp, ...Array<string>(11).fill("n/a")]);
    }
  }
  out.push(
    table(["Variant", "Split", "Notes", "Gold facts", "Precision", "Recall", "Negatives leaked", "Class. accuracy", "Provenance accuracy", "Wrong supersedes", "Junk appends", "Traps sprung", "Effective-from accuracy", "Overwrite violations"], rows),
    "",
  );
  for (const v of r.variants) {
    for (const sp of splits) {
      const s = v.splits[sp];
      if (!s) continue;
      out.push(
        `${v.variant} ${sp}, by class (gold, found, correct):`,
        "",
        table(
          ["Class", "Gold", "Found", "Correct"],
          (["duplicate", "update", "contradiction", "new"] as const).map((c) => [c, String(s.byClass[c].gold), String(s.byClass[c].found), String(s.byClass[c].correct)]),
        ),
        "",
      );
      if (s.unreadable && s.unreadable.length > 0) out.push(`Could not read (${v.variant} ${sp}): ${s.unreadable.join("; ")}.`, "");
      if (s.missed.length > 0) out.push(`Missed (${v.variant} ${sp}): ${s.missed.join("; ")}.`, "");
      if (s.invariant.violations.length > 0) out.push(`Overwrite violations (${v.variant} ${sp}): ${s.invariant.violations.join("; ")}.`, "");
      if (s.wrongSupersedes.details.length > 0) out.push(`Wrong supersedes (${v.variant} ${sp}): ${s.wrongSupersedes.details.join("; ")}.`, "");
      if (s.junkAppends.details.length > 0) out.push(`Junk appends (${v.variant} ${sp}): ${s.junkAppends.details.join("; ")}.`, "");
      if (s.traps.details.length > 0) out.push(`Traps sprung (${v.variant} ${sp}): ${s.traps.details.join("; ")}.`, "");
    }
    if (v.unavailable) out.push(`${v.variant}: ${v.unavailable}.`, "");
  }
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
    `- Corpus: ${m.corpus.files} files, ${m.corpus.docs} searchable lines`,
    `- Split: ${DEV_PERCENT}% dev, ${100 - DEV_PERCENT}% test, by a stable hash of the query id (never chosen by hand). Reported: ${m.splits.join(", ")}.`,
    "",
  ];
  if (report.retrieval) out.push(retrievalSection(report.retrieval, m.splits));
  if (report.stale) out.push(staleSection(report.stale, m.splits));
  if (report.privacy) out.push(privacySection(report.privacy));
  if (report.consolidate) out.push(consolidateSection(report.consolidate));
  if (report.ingest) out.push(ingestSection(report.ingest, m.splits));
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}
