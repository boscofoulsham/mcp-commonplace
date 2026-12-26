// outputSchema for the run tools (contract A), spread into OUTPUT_SCHEMAS. Loose objects, as there.
import { z } from "zod";
import { EVENT_KINDS, RUN_STATUSES } from "../core/runs/types.ts";

const run = z.looseObject({
  id: z.string(),
  title: z.string(),
  repo: z.string().nullable(),
  chat_url: z.string().nullable(),
  agent: z.string().nullable(),
  parent_id: z.string().nullable(),
  status: z.enum(RUN_STATUSES),
  started_at: z.string(),
  updated_at: z.string(),
  needs: z.looseObject({ question: z.string(), options: z.array(z.string()), url: z.string().nullable() }).nullable(),
  result: z.string().nullable(),
});

const event = z.looseObject({
  run_id: z.string(),
  at: z.string(),
  kind: z.enum(EVENT_KINDS),
  text: z.string().nullable(),
  data: z.looseObject({}).nullable(),
});

const notice = z.string().min(1);
const written = z.looseObject({ notice, run, event: event.nullable() });

export const RUN_OUTPUT_SCHEMAS = {
  run_start: z.looseObject({ notice, run }),
  run_update: written,
  run_finish: written,
  // { runs } for a list, { run, events } when an id is given.
  run_list: z.looseObject({
    notice,
    runs: z.array(run).optional(),
    truncated: z.boolean().optional(),
    run: run.optional(),
    events: z.array(event).optional(),
    events_truncated: z.boolean().optional(),
  }),
};
