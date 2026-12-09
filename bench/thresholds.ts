// Pass/fail thresholds (bench/thresholds.json) evaluated against a report. One place for every
// number CI enforces. A check whose data is missing from the report is "not_run", never a pass.
import { z } from "zod";
import type { BenchReport } from "./report.ts";
import { SYSTEM_NAMES } from "./system-names.ts";

const Bound = { min: z.number().optional(), max: z.number().optional() };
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
const ConsolidateCheck = z.strictObject({
  id: z.string().min(1),
  suite: z.literal("consolidate"),
  variant: z.enum(["lexical", "embedding"]),
  kind: z.enum(["duplicates", "conflicts"]),
  metric: z.enum(["precision", "recall"]),
  ...Bound,
});

const Check = z
  .discriminatedUnion("suite", [RetrievalCheck, StaleCheck, PrivacyCheck, ConsolidateCheck])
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
    case "consolidate": {
      const v = report.consolidate?.variants.find((x) => x.variant === check.variant);
      return v?.[check.kind]?.[check.metric] ?? null;
    }
  }
}

export interface CheckOutcome {
  id: string;
  status: "pass" | "fail" | "not_run";
  value: number | null;
  /** One line, e.g. "retrieval-hybrid-recall5: 0.712 >= 0.5". */
  text: string;
}

export function evaluate(report: BenchReport, check: Check): CheckOutcome {
  const value = lookup(report, check);
  if (value === null) return { id: check.id, status: "not_run", value, text: `${check.id}: not run (no measured value in this report)` };
  const ok = check.min !== undefined ? value >= check.min : value <= (check.max ?? Infinity);
  const bound = check.min !== undefined ? `>= ${check.min}` : `<= ${check.max}`;
  return { id: check.id, status: ok ? "pass" : "fail", value, text: `${check.id}: ${value.toFixed(3)} ${bound}` };
}

export function evaluateAll(report: BenchReport, thresholds: Thresholds): CheckOutcome[] {
  return thresholds.checks.map((c) => evaluate(report, c));
}
