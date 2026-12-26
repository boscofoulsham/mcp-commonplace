// The status rules of contract A, as pure functions. The in-memory store applies them directly;
// src/store/runs-d1.ts expresses the same rules in SQL so that each write is one transaction.
// Change both together: tests/runs-contract.test.ts runs every rule against both.
//
// - A given status wins. needs without a status means needs_you. needs is kept only with needs_you.
// - A finished run takes no new status, except run_update with "running", which reopens it.
// - Repeating a finish with the same status and result changes nothing.
import { FINISHED_STATUSES, type Run, type RunChange, type RunStatus } from "./types.ts";

export function isFinished(status: RunStatus): boolean {
  return (FINISHED_STATUSES as readonly string[]).includes(status);
}

/** The status the change asks for, or null if it asks for none. */
export function requestedStatus(change: RunChange): RunStatus | null {
  return change.finish?.status ?? change.status ?? (change.needs ? "needs_you" : null);
}

/** Why the change may not be made to this run, or null if it may. */
export function refusal(run: Run, change: RunChange): string | null {
  if (!isFinished(run.status)) return null;
  const status = requestedStatus(change);
  if (status !== null && status !== run.status && !(status === "running" && !change.finish)) {
    return `Run ${run.id} has already finished as "${run.status}".`;
  }
  if (change.finish && run.result !== null && run.result !== change.finish.result) {
    return `Run ${run.id} has already finished as "${run.status}" with a different result.`;
  }
  return null;
}

/** True if the change is a finish that has already happened. */
export function isRepeatFinish(run: Run, change: RunChange): boolean {
  return change.finish !== undefined && run.status === change.finish.status && run.result === change.finish.result;
}

/** The run after an allowed change. `stored` says whether an event is being added with it. */
export function nextRun(run: Run, change: RunChange, now: string, stored: boolean): Run {
  const status = requestedStatus(change) ?? run.status;
  const unchanged = isRepeatFinish(run, change) && !stored;
  return {
    ...run,
    title: change.title ?? run.title,
    repo: change.repo === undefined ? run.repo : change.repo,
    chat_url: change.chat_url === undefined ? run.chat_url : change.chat_url,
    agent: change.agent === undefined ? run.agent : change.agent,
    status,
    needs: status !== "needs_you" ? null : change.needs === undefined ? run.needs : change.needs,
    result: change.finish ? change.finish.result : isFinished(status) ? run.result : null,
    updated_at: unchanged || run.updated_at > now ? run.updated_at : now,
  };
}
