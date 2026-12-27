// The run tools of contract A (docs/v3-contracts.md, docs/runs.md): live run state for agents and
// dashboards. Added to TOOLS after the memory tools. Runtime-agnostic; storage is ctx.runs.
import { z } from "zod";
import { isFinished, refusal } from "./runs/transitions.ts";
import { LIMITS_RUNS as L, type Run, type RunChange, type RunEvent, type RunStore } from "./runs/types.ts";
import { checkPrivacy, fields, normaliseEvent, normaliseNeeds, normaliseUrl } from "./runs/validation.ts";
import { DATA_NOTICE, LIMITS, MemoryError, type ToolAnnotations, type ToolContext, type ToolDef, type ToolOutput } from "./types.ts";

interface Spec<S extends z.ZodType> {
  name: string;
  title: string;
  description: string;
  schema: S;
  annotations: ToolAnnotations;
  run: (runs: RunStore, owner: number, ctx: ToolContext, input: z.output<S>) => Promise<ToolOutput>;
}

function defineTool<S extends z.ZodType>(spec: Spec<S>): ToolDef {
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    inputSchema: spec.schema,
    annotations: spec.annotations,
    handler: async (ctx, raw) => {
      if (!ctx.runs) {
        throw new MemoryError("NOT_CONFIGURED", "Live run state is not set up on this server.", {
          hint: "The server owner binds a Cloudflare D1 database as RUNS_DB (docs/runs.md). Local stdio mode has no run store: connect to the deployed server. The memory tools work as usual.",
        });
      }
      const owner = ctx.actor.userId;
      if (!Number.isSafeInteger(owner)) throw new MemoryError("FORBIDDEN", "Runs need a signed-in GitHub user.");
      const parsed = spec.schema.safeParse(raw ?? {});
      if (!parsed.success) {
        const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.length ? i.path.join(".") : "input"}: ${i.message}`);
        throw new MemoryError("INVALID_FORMAT", `Invalid tool input: ${issues.join("; ")}`, {
          hint: "Check the tool's input schema and try again.",
        });
      }
      try {
        return await spec.run(ctx.runs, owner as number, ctx, parsed.data);
      } catch (err) {
        if (err instanceof MemoryError) throw err;
        // The database's own message stays in the log: it can quote SQL.
        console.error(`tool ${spec.name}: the run store failed (${err instanceof Error ? err.name : typeof err})`);
        throw new MemoryError("UPSTREAM_ERROR", "The run store could not be reached.", { hint: "Try again shortly." });
      }
    },
  };
}

/** 128 random bits, base64url. */
function newId(prefix: "run" | "ev"): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${prefix}_${b64}`;
}

const notFound = (id: string, what = "run") =>
  new MemoryError("NOT_FOUND", `No ${what} with id ${id.slice(0, 64)}.`, { hint: "run_list shows your runs." });

function runLines(run: Run): string {
  const where = [run.repo, run.agent].filter(Boolean).join(", ");
  const lines = [`${run.id} [${run.status}] ${run.title}${where ? ` (${where})` : ""}`];
  lines.push(`  started ${run.started_at}, updated ${run.updated_at}${run.parent_id ? `, child of ${run.parent_id}` : ""}`);
  if (run.chat_url) lines.push(`  chat: ${run.chat_url}`);
  if (run.needs) {
    const options = run.needs.options.length ? ` Options: ${run.needs.options.join(" | ")}.` : "";
    lines.push(`  needs: ${run.needs.question}${options}${run.needs.url ? ` ${run.needs.url}` : ""}`);
  }
  if (run.result !== null) lines.push(`  result: ${run.result}`);
  return lines.join("\n");
}

function eventLine(e: RunEvent): string {
  return `- ${e.at} ${e.kind}${e.text === null ? "" : `: ${e.text}`}${e.data === null ? "" : ` ${JSON.stringify(e.data)}`}`;
}

/** As many items as fit in one tool result, taken in order; always at least one. */
function fitting<T>(items: readonly T[], size: (item: T) => number): T[] {
  let left = LIMITS.maxResultChars - 2000;
  const out: T[] = [];
  for (const item of items) {
    left -= size(item);
    if (left < 0 && out.length > 0) break;
    out.push(item);
  }
  return out;
}

function written(run: Run, event: RunEvent | null): ToolOutput {
  return {
    text: [DATA_NOTICE, runLines(run), ...(event ? [eventLine(event)] : [])].join("\n"),
    data: { notice: DATA_NOTICE, run, event },
  };
}

async function change(runs: RunStore, owner: number, ctx: ToolContext, id: string, what: RunChange): Promise<ToolOutput> {
  const result = await runs.apply(owner, id, what, { now: ctx.now().toISOString(), eventId: newId("ev") });
  if (result.applied) return written(result.run!, result.event);
  if (!result.run) throw notFound(id);
  const why = refusal(result.run, what);
  if (why !== null) {
    throw new MemoryError("INVALID_FORMAT", why, {
      hint: 'To reopen it, call run_update with status "running". Events can be added without a status.',
      details: { status: result.run.status },
    });
  }
  throw new MemoryError("TOO_LARGE", `Run ${result.run.id} already holds ${L.maxEventsPerRun} events.`, {
    hint: "Start a follow-up run with parent_id set to this one. Status changes without an event still work.",
  });
}

const statusNote = "queued, running, needs_you, checking, done or failed";

const runStart = defineTool({
  name: "run_start",
  title: "Start a run",
  description:
    "Record that you have started a piece of work, so the user and other agents can see it live. Returns the run with its id; keep the id and report with run_update and run_finish. " +
    `status is ${statusNote} (default running). Pass needs (a question for the user, with optional options and https url) if you are waiting for them; that means needs_you. ` +
    "Pass parent_id for a sub-task of another run. Text goes through the same privacy filter as memory.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  schema: z.object({
    title: fields.title.describe("Short name of the work, one line"),
    repo: fields.repo.nullable().optional().describe("e.g. owner/name"),
    chat_url: fields.chat_url.nullable().optional().describe("https link to the conversation"),
    agent: fields.agent.nullable().optional().describe("Which agent is doing it"),
    parent_id: fields.id.nullable().optional().describe("Id of the run this is a sub-task of"),
    status: fields.status.optional().describe("Default running, or needs_you with needs"),
    needs: fields.needs.nullable().optional().describe("What you need from the user: question, options, https url"),
  }),
  run: async (runs, owner, ctx, input) => {
    checkPrivacy("title", input.title);
    if (input.repo) checkPrivacy("repo", input.repo);
    if (input.agent) checkPrivacy("agent", input.agent);
    const needs = input.needs ? normaliseNeeds(input.needs) : null;
    const status = input.status ?? (needs ? "needs_you" : "running");
    const now = ctx.now().toISOString();
    const run: Run = {
      id: newId("run"),
      title: input.title,
      repo: input.repo ?? null,
      chat_url: input.chat_url ? normaliseUrl("chat_url", input.chat_url) : null,
      agent: input.agent ?? null,
      parent_id: input.parent_id ?? null,
      status,
      started_at: now,
      updated_at: now,
      needs: status === "needs_you" ? needs : null,
      result: null,
    };
    if (!(await runs.create(owner, run))) throw notFound(run.parent_id!, "parent run");
    return { text: [DATA_NOTICE, runLines(run)].join("\n"), data: { notice: DATA_NOTICE, run } };
  },
});

/** An event's fields sent beside "event" would be dropped in silence, and the check or handback would look recorded. */
function refuseMisplacedEvent(input: Record<string, unknown>): void {
  const misplaced = ["kind", "text", "data"].filter((key) => key in input);
  if (misplaced.length === 0) return;
  throw new MemoryError("INVALID_FORMAT", `Nothing was recorded: ${misplaced.join(", ")} belong${misplaced.length === 1 ? "s" : ""} inside event.`, {
    hint: 'Send event: { "kind": "check", "text": "...", "data": { ... } }.',
  });
}

const runUpdate = defineTool({
  name: "run_update",
  title: "Update a run",
  description:
    "Report progress on a run: change its status or details and/or add one event { kind: progress, decision, check, handback or error; text; data }. " +
    "A check event's data is { claim, verdict: verified, refuted, unproven or skipped; evidence; checker }. " +
    "needs means needs_you; any other status clears needs. A finished run accepts events but no new status, except status running, which reopens it. " +
    "Returns the run and the event (null if none was sent).",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  // Loose, so that refuseMisplacedEvent can see an event's fields sent beside "event".
  schema: z.looseObject({
    id: fields.id.describe("The run's id, from run_start or run_list"),
    status: fields.status.optional().describe("New status"),
    needs: fields.needs.nullable().optional().describe("Question for the user (means needs_you); null removes it"),
    title: fields.title.optional().describe("New title"),
    repo: fields.repo.nullable().optional().describe("New repo; null removes it"),
    chat_url: fields.chat_url.nullable().optional().describe("New https chat link; null removes it"),
    agent: fields.agent.nullable().optional().describe("New agent name; null removes it"),
    event: fields.event.optional().describe("One event to add: kind, text, data"),
  }),
  run: async (runs, owner, ctx, { id, ...input }) => {
    refuseMisplacedEvent(input);
    const what: RunChange = {};
    if (input.status !== undefined) what.status = input.status;
    if (input.needs !== undefined) what.needs = input.needs === null ? null : normaliseNeeds(input.needs);
    if (input.title !== undefined) {
      checkPrivacy("title", input.title);
      what.title = input.title;
    }
    for (const key of ["repo", "agent"] as const) {
      const value = input[key];
      if (value === undefined) continue;
      if (value !== null) checkPrivacy(key, value);
      what[key] = value;
    }
    if (input.chat_url !== undefined) what.chat_url = input.chat_url === null ? null : normaliseUrl("chat_url", input.chat_url);
    if (input.event !== undefined) what.event = normaliseEvent(input.event);
    return change(runs, owner, ctx, id, what);
  },
});

const runFinish = defineTool({
  name: "run_finish",
  title: "Finish a run",
  description:
    "Mark a run done or failed with a short result of what happened. Safe to repeat with the same status and result. Optionally add a last event, usually kind handback or error.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  // Loose for the same reason as run_update.
  schema: z.looseObject({
    id: fields.id.describe("The run's id"),
    status: z.enum(["done", "failed"]).describe("How it ended"),
    result: fields.result.describe("Short account of what happened"),
    event: fields.event.optional().describe("A last event, usually handback or error"),
  }),
  run: async (runs, owner, ctx, input) => {
    refuseMisplacedEvent(input);
    checkPrivacy("result", input.result);
    const what: RunChange = { finish: { status: input.status, result: input.result } };
    if (input.event !== undefined) what.event = normaliseEvent(input.event);
    return change(runs, owner, ctx, input.id, what);
  },
});

const runList = defineTool({
  name: "run_list",
  title: "List runs",
  description:
    "See what work is in progress or has finished, newest activity first. Filter by status (one or a list), open_only (not done or failed), repo or parent_id. " +
    "Pass id to get one run with its events, oldest first.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  schema: z.object({
    status: z.union([fields.status, z.array(fields.status).min(1).max(6)]).optional().describe("One status or a list"),
    open_only: z.boolean().optional().describe("Leave out done and failed runs"),
    repo: fields.repo.optional().describe("Only runs for this repo"),
    parent_id: fields.id.optional().describe("Only sub-tasks of this run"),
    limit: z.int().min(1).max(L.maxListLimit).optional().describe(`Default ${L.defaultListLimit}`),
    id: fields.id.optional().describe("One run with its events; the filters are then ignored"),
  }),
  run: async (runs, owner, _ctx, input) => {
    if (input.id !== undefined) {
      const found = await runs.get(owner, input.id, L.maxEventsReturned);
      if (!found) throw notFound(input.id);
      // Keep the newest events when they do not all fit.
      const events = fitting([...found.events].reverse(), (e) => JSON.stringify(e).length + 1).reverse();
      const truncated = found.truncated || events.length < found.events.length;
      const head = [DATA_NOTICE, runLines(found.run), truncated ? "Older events are left out." : "Events, oldest first:"];
      return {
        text: [...head, ...events.map(eventLine)].join("\n"),
        data: { notice: DATA_NOTICE, run: found.run, events, events_truncated: truncated },
      };
    }
    const found = await runs.list(owner, {
      limit: input.limit ?? L.defaultListLimit,
      ...(input.status !== undefined ? { statuses: [input.status].flat() } : {}),
      ...(input.open_only ? { openOnly: true } : {}),
      ...(input.repo !== undefined ? { repo: input.repo } : {}),
      ...(input.parent_id !== undefined ? { parentId: input.parent_id } : {}),
    });
    const shown = fitting(found, (r) => JSON.stringify(r).length + 1);
    const truncated = shown.length < found.length;
    const open = shown.filter((r) => !isFinished(r.status)).length;
    const head = `${shown.length} run${shown.length === 1 ? "" : "s"}, ${open} open${truncated ? "; more left out, filter or lower the limit" : ""}.`;
    return {
      text: [DATA_NOTICE, head, ...shown.map(runLines)].join("\n"),
      data: { notice: DATA_NOTICE, runs: shown, truncated },
    };
  },
});

export const RUN_TOOLS: ToolDef[] = [runStart, runUpdate, runFinish, runList];
