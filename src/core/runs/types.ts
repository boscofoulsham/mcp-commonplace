// Contract A (docs/v3-contracts.md): live run state. Shapes, limits and the store interface.
// Runtime-agnostic: no Workers or Node imports. Every store method takes the owner (the signed-in
// GitHub user's numeric id) first, and must never return or change another owner's rows.

export const RUN_STATUSES = ["queued", "running", "needs_you", "checking", "done", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const FINISHED_STATUSES = ["done", "failed"] as const;
export type FinishedStatus = (typeof FINISHED_STATUSES)[number];
export const EVENT_KINDS = ["progress", "decision", "check", "handback", "error"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
export const VERDICTS = ["verified", "refuted", "unproven", "skipped"] as const;

export interface Needs {
  question: string;
  options: string[];
  url: string | null;
}

export interface Run {
  id: string;
  title: string;
  repo: string | null;
  chat_url: string | null;
  agent: string | null;
  parent_id: string | null;
  status: RunStatus;
  started_at: string;
  updated_at: string;
  needs: Needs | null;
  result: string | null;
}

export interface NewEvent {
  kind: EventKind;
  text: string | null;
  data: Record<string, unknown> | null;
}

export interface RunEvent extends NewEvent {
  /** Extra to the contract: lets a reader that polls tell events apart. */
  id: string;
  run_id: string;
  at: string;
}

/** A validated change to one run. An absent field is left as it is. */
export interface RunChange {
  title?: string;
  repo?: string | null;
  chat_url?: string | null;
  agent?: string | null;
  status?: RunStatus;
  needs?: Needs | null;
  /** run_finish: sets the status and the result together. */
  finish?: { status: FinishedStatus; result: string };
  event?: NewEvent;
}

export interface Stamp {
  /** ISO 8601 UTC. */
  now: string;
  /** Id for change.event, unused without one. */
  eventId: string;
}

export interface ApplyResult {
  /** False: nothing was written, because there is no such run or the change is refused (see transitions.ts). */
  applied: boolean;
  /** The run after the call; null if this owner has no run with that id. */
  run: Run | null;
  /** The event stored (or, for a repeated finish, the identical one already stored). */
  event: RunEvent | null;
}

export interface ListQuery {
  statuses?: readonly RunStatus[];
  openOnly?: boolean;
  repo?: string;
  parentId?: string;
  limit: number;
}

export interface RunStore {
  /** False, writing nothing, if run.parent_id names no run of this owner. */
  create(owner: number, run: Run): Promise<boolean>;
  /** Atomic: the change and its event are both written or neither is, whatever runs concurrently. */
  apply(owner: number, id: string, change: RunChange, stamp: Stamp): Promise<ApplyResult>;
  /** The run and its newest `eventLimit` events, oldest first. */
  get(owner: number, id: string, eventLimit: number): Promise<{ run: Run; events: RunEvent[]; truncated: boolean } | null>;
  /** Newest updated_at first; ties newest-created first. */
  list(owner: number, query: ListQuery): Promise<Run[]>;
}

export const LIMITS_RUNS = {
  title: 200,
  repo: 200,
  agent: 100,
  result: 4000,
  question: 1000,
  options: 10,
  option: 200,
  url: 2000,
  eventText: 4000,
  /** Characters of event.data as JSON. */
  eventData: 8000,
  dataDepth: 6,
  maxEventsPerRun: 2000,
  maxEventsReturned: 500,
  defaultListLimit: 50,
  maxListLimit: 200,
} as const;
