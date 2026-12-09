// Checks (bench/thresholds.json) evaluated against a report. One place for every number.
// Two kinds: a "floor" is a regression guard and fails CI; a "target" is where we want to be and is
// only reported. A check whose data is missing from the report is "not_run", never a pass.
import { z } from "zod";
import type { BenchReport } from "./report.ts";
import { SYSTEM_NAMES } from "./system-names.ts";

const Bound = { kind: z.enum(["floor", "target"]), min: z.number().optional(), max: z.number().optional() };
const System = z.enum(SYSTEM_NAMES);
const Split = z.enum(["dev", "test"]);

const RetrievalCheck = z.strictObject({
  id: z.string().min(1),
  suite: z.literal("retrieval"),
  system: System,
  split: Split,
  metric: z.enum(["recall5", "mrr", "ndcg10"]),
  ...Bound,
});
const StaleCheck = z.strictObject({
  id: z.string().min(1),
  suite: z.literal("stale"),
  system: System,
  split: Split,
  group: z.enum(["marked", "unmarked", "all"]),
  metric: z.enum(["accuracyAt1", "currentInTop5", "staleLeakRate"]),
  ...Bound,
});
const PrivacyCheck = z.strictObject({
  id: z.string().min(1),
  suite: z.literal("privacy"),
  metric: z.enum(["precision", "recall", "injectionRate", "noticeRate"]),
  ...Bound,
});
// One privacy category's recall, e.g. government_id. The category name is free text because it comes
// from the labelled data; a name with no cases in the report is "not run".
const PrivacyCategoryCheck = z.strictObject({
  id: z.string().min(1),
  suite: z.literal("privacy-category"),
  category: z.string().min(1),
  ...Bound,
});
const ConsolidateCheck = z.strictObject({
  id: z.string().min(1),
  suite: z.literal("consolidate"),
  variant: z.enum(["lexical", "embedding"]),
  pairs: z.enum(["duplicates", "conflicts"]),
  metric: z.enum(["precision", "recall"]),
  ...Bound,
});

const IngestCheck = z.strictObject({
  id: z.string().min(1),
  suite: z.literal("ingest"),
  variant: z.enum(["lexical", "hybrid"]),
  split: Split,
  metric: z.enum([
    "precision",
    "recall",
    "classificationAccuracy",
    "provenanceAccuracy",
    "negativesLeaked",
    "invariantViolations",
    "wrongSupersedes",
    "junkAppends",
    "trapsSprung",
    "effectiveFromAccuracy",
  ]),
  ...Bound,
});

const Check = z
  .discriminatedUnion("suite", [RetrievalCheck, StaleCheck, PrivacyCheck, PrivacyCategoryCheck, ConsolidateCheck, IngestCheck])
  .refine((c) => (c.min === undefined) !== (c.max === undefined), { error: "give exactly one of min and max" });

export const ThresholdsSchema = z.strictObject({
  note: z.string().optional(),
  checks: z
    .array(Check)
    .min(1)
    .refine((cs) => new Set(cs.map((c) => c.id)).size === cs.length, { error: "check ids must be unique" }),
});

export type Check = z.infer<typeof Check>;
export type Thresholds = z.infer<typeof ThresholdsSchema>;

export function parseThresholds(json: unknown): Thresholds {
  const parsed = ThresholdsSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`invalid thresholds: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}

/** The measured value a check looks at, or null when the report has no such number. */
export function lookup(report: BenchReport, check: Check): number | null {
  switch (check.suite) {
    case "retrieval": {
      const s = report.retrieval?.systems.find((x) => x.system === check.system);
      return s?.splits[check.split]?.overall[check.metric] ?? null;
    }
    case "stale": {
      const s = report.stale?.systems.find((x) => x.system === check.system);
      return s?.splits[check.split]?.[check.group][check.metric] ?? null;
    }
    case "privacy": {
      const p = report.privacy;
      if (!p) return null;
      if (check.metric === "injectionRate") return p.injection.rate;
      if (check.metric === "noticeRate") return p.notice.rate;
      return p[check.metric];
    }
    case "privacy-category":
      return report.privacy?.byCategory[check.category]?.recall ?? null;
    case "consolidate": {
      const v = report.consolidate?.variants.find((x) => x.variant === check.variant);
      return v?.[check.pairs]?.[check.metric] ?? null;
    }
    case "ingest": {
      const s = report.ingest?.variants.find((x) => x.variant === check.variant)?.splits[check.split];
      if (!s) return null;
      switch (check.metric) {
        case "precision":
          return s.extraction.precision;
        case "recall":
          return s.extraction.recall;
        case "classificationAccuracy":
          return s.classification.accuracy;
        case "provenanceAccuracy":
          return s.provenance.accuracy;
        case "negativesLeaked":
          return s.negatives.leaked;
        case "invariantViolations":
          return s.invariant.violations.length;
        case "wrongSupersedes":
          return s.wrongSupersedes.wrong;
        case "junkAppends":
          return s.junkAppends.junk;
        case "trapsSprung":
          return s.traps.sprung;
        case "effectiveFromAccuracy":
          return s.effectiveFrom.accuracy;
      }
    }
  }
}

export interface CheckOutcome {
  id: string;
  kind: "floor" | "target";
  status: "pass" | "fail" | "not_run";
  value: number | null;
  /** Floors read PASS, FAIL or NOT RUN; targets read MET, MISSED or NOT RUN. */
  label: "PASS" | "FAIL" | "MET" | "MISSED" | "NOT RUN";
  /** One line, e.g. "retrieval-hybrid-recall5: 0.712 >= 0.5". For a missed target it ends with the gap. */
  text: string;
}

const LABELS = {
  floor: { pass: "PASS", fail: "FAIL", not_run: "NOT RUN" },
  target: { pass: "MET", fail: "MISSED", not_run: "NOT RUN" },
} as const;

export function evaluate(report: BenchReport, check: Check): CheckOutcome {
  const value = lookup(report, check);
  const outcome = (status: CheckOutcome["status"], text: string): CheckOutcome => ({
    id: check.id, kind: check.kind, status, value, label: LABELS[check.kind][status], text,
  });
  if (value === null) return outcome("not_run", `${check.id}: not run (no measured value in this report)`);
  const ok = check.min !== undefined ? value >= check.min : value <= (check.max ?? Infinity);
  const bound = check.min !== undefined ? `>= ${check.min}` : `<= ${check.max}`;
  const gap = check.min !== undefined ? check.min - value : value - (check.max ?? 0);
  const text = `${check.id}: ${value.toFixed(3)} ${bound}`;
  return outcome(ok ? "pass" : "fail", ok || check.kind === "floor" ? text : `${text} (gap ${gap.toFixed(3)})`);
}

export function evaluateAll(report: BenchReport, thresholds: Thresholds): CheckOutcome[] {
  return thresholds.checks.map((c) => evaluate(report, c));
}

/** CI outcome: non-zero only when a floor fails or a floor did not run. Targets never fail it. */
export function exitCodeFor(outcomes: CheckOutcome[]): 0 | 1 {
  return outcomes.some((o) => o.kind === "floor" && o.status !== "pass") ? 1 : 0;
}

/** The "## Thresholds" block printed by `npm run bench`: floors first, then targets, then a tally. */
export function renderOutcomes(outcomes: CheckOutcome[]): string {
  const lines = ["## Thresholds", ""];
  for (const kind of ["floor", "target"] as const) {
    const group = outcomes.filter((o) => o.kind === kind);
    lines.push(kind === "floor" ? "Floors (a failure fails CI):" : "Targets (reported, never fail CI):", "");
    for (const o of group) lines.push(`- ${o.label} ${o.text}`);
    lines.push("");
  }
  const count = (kind: CheckOutcome["kind"], status: CheckOutcome["status"]): number =>
    outcomes.filter((o) => o.kind === kind && o.status === status).length;
  lines.push(
    `Floors: ${count("floor", "pass")} passed, ${count("floor", "fail")} failed, ${count("floor", "not_run")} not run. ` +
      `Targets: ${count("target", "pass")} met, ${count("target", "fail")} missed, ${count("target", "not_run")} not run.`,
  );
  return lines.join("\n");
}
