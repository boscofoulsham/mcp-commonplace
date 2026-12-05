// Record schemas shared with markscheme: markscheme.handback/v1 and markscheme.outcome/v1.
// Records are strict (unknown keys rejected). Tool inputs omit the fields the server fills in.
import { z } from "zod";

export const HANDBACK_SCHEMA_ID = "markscheme.handback/v1";
export const OUTCOME_SCHEMA_ID = "markscheme.outcome/v1";

/** hb_YYYY-MM-DD_<6 hex>, e.g. hb_2026-12-05_a1b2c3. */
export const HANDBACK_ID = /^hb_\d{4}-\d{2}-\d{2}_[0-9a-f]{6}$/;

export const TestRunSchema = z.strictObject({
  command: z.string().min(1).max(1000).describe("The exact command that was run, e.g. \"npm test\"."),
  result: z.enum(["pass", "fail", "not_run"]).describe("pass, fail, or not_run if it was planned but not run."),
  summary: z.string().max(2000).optional().describe("Optional short summary of the output, e.g. \"42 passed, 0 failed\"."),
});

const handbackInputShape = {
  agent: z.string().min(1).max(100).describe("Agent name, e.g. \"claude-code\"."),
  model: z.string().min(1).max(100).describe("Model id that did the work, e.g. \"claude-sonnet-5-5\"."),
  repo: z.string().max(200).optional().describe("Repository the work was in, as owner/name, if any."),
  task: z.string().min(1).max(4000).describe("One or two sentences describing the task you were given."),
  claims: z
    .array(z.string().min(1).max(1000))
    .max(50)
    .describe("Each specific claim you are making about the result, one per item, e.g. \"All tests pass\"."),
  tests_run: z
    .array(TestRunSchema)
    .max(50)
    .describe("Every test or check command you actually ran, with its result. Use an empty list if you ran none."),
  files_changed: z.array(z.string().min(1).max(300)).max(500).optional().describe("Paths of files you changed, if any."),
  commit: z.string().max(100).optional().describe("Commit SHA of the work, if committed."),
};

/** log_handback input: the server fills schema, id, ts and client. */
export const HandbackInputSchema = z.strictObject(handbackInputShape);

/** A stored markscheme.handback/v1 record. */
export const HandbackRecordSchema = z.strictObject({
  schema: z.literal(HANDBACK_SCHEMA_ID),
  id: z.string().regex(HANDBACK_ID),
  ts: z.iso.datetime({ offset: true }),
  agent: z.string().min(1),
  model: z.string().min(1),
  client: z.string().min(1).optional(),
  repo: z.string().optional(),
  task: z.string().min(1),
  claims: z.array(z.string()),
  tests_run: z.array(
    z.strictObject({
      command: z.string(),
      result: z.enum(["pass", "fail", "not_run"]),
      summary: z.string().optional(),
    }),
  ),
  files_changed: z.array(z.string()).optional(),
  commit: z.string().optional(),
});

const outcomeInputShape = {
  handback_id: z
    .string()
    .regex(HANDBACK_ID)
    .describe("The id returned by log_handback for the work this outcome is about, e.g. \"hb_2026-12-05_a1b2c3\"."),
  kind: z
    .enum(["accepted", "bug", "rework", "revert", "claim_false"])
    .describe("accepted, bug (a defect found later), rework (needed changes), revert (work undone) or claim_false (a claim in the handback was untrue)."),
  severity: z.enum(["low", "medium", "high"]).optional().describe("For bug outcomes: low, medium or high."),
  note: z.string().max(4000).optional().describe("Short explanation of what happened."),
};

/** log_outcome input: the server fills schema and ts. */
export const OutcomeInputSchema = z.strictObject(outcomeInputShape);

/** A stored markscheme.outcome/v1 record. */
export const OutcomeRecordSchema = z.strictObject({
  schema: z.literal(OUTCOME_SCHEMA_ID),
  handback_id: z.string().min(1),
  ts: z.iso.datetime({ offset: true }),
  kind: z.enum(["accepted", "bug", "rework", "revert", "claim_false"]),
  severity: z.enum(["low", "medium", "high"]).optional(),
  note: z.string().optional(),
});

export type HandbackInput = z.infer<typeof HandbackInputSchema>;
export type HandbackRecord = z.infer<typeof HandbackRecordSchema>;
export type OutcomeInput = z.infer<typeof OutcomeInputSchema>;
export type OutcomeRecord = z.infer<typeof OutcomeRecordSchema>;

/** New handback id for a given instant: hb_YYYY-MM-DD_<6 random hex>. */
export function newHandbackId(now: Date): string {
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `hb_${now.toISOString().slice(0, 10)}_${hex}`;
}
