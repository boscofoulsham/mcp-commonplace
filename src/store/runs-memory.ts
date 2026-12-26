// In-memory RunStore, for tests and the local fake server (scripts/fake-runs.ts). Nothing persists.
// Each method does its work without awaiting, so it is atomic like a D1 batch.
import { isRepeatFinish, isFinished, nextRun, refusal } from "../core/runs/transitions.ts";
import {
  LIMITS_RUNS,
  type ApplyResult,
  type ListQuery,
  type Run,
  type RunChange,
  type RunEvent,
  type RunStore,
  type Stamp,
} from "../core/runs/types.ts";

interface Row {
  owner: number;
  run: Run;
  /** In the order written. */
  events: RunEvent[];
}

export class InMemoryRunStore implements RunStore {
  /** Insertion order is creation order. */
  private readonly rows = new Map<string, Row>();

  private row(owner: number, id: string): Row | undefined {
    const row = this.rows.get(id);
    return row?.owner === owner ? row : undefined;
  }

  async create(owner: number, run: Run): Promise<boolean> {
    if (run.parent_id !== null && !this.row(owner, run.parent_id)) return false;
    if (this.rows.has(run.id)) throw new Error("duplicate run id");
    this.rows.set(run.id, { owner, run: structuredClone(run), events: [] });
    return true;
  }

  async apply(owner: number, id: string, change: RunChange, stamp: Stamp): Promise<ApplyResult> {
    const row = this.row(owner, id);
    if (!row) return { applied: false, run: null, event: null };
    const refused = (): ApplyResult => ({ applied: false, run: structuredClone(row.run), event: null });
    if (refusal(row.run, change) !== null) return refused();

    let event: RunEvent | null = null;
    let stored = false;
    if (change.event) {
      const { kind, text, data } = change.event;
      const same = JSON.stringify([kind, text, data]);
      if (isRepeatFinish(row.run, change)) {
        event = row.events.find((e) => JSON.stringify([e.kind, e.text, e.data]) === same) ?? null;
      }
      if (!event) {
        if (row.events.length >= LIMITS_RUNS.maxEventsPerRun) return refused();
        event = structuredClone({ id: stamp.eventId, run_id: id, at: stamp.now, kind, text, data });
        stored = true;
      }
    }
    row.run = structuredClone(nextRun(row.run, change, stamp.now, stored));
    if (stored) row.events.push(event!);
    return { applied: true, run: structuredClone(row.run), event: structuredClone(event) };
  }

  async get(owner: number, id: string, eventLimit: number): Promise<{ run: Run; events: RunEvent[]; truncated: boolean } | null> {
    const row = this.row(owner, id);
    if (!row) return null;
    // A stable sort, so events with the same time stay in the order written.
    const events = [...row.events].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    return {
      run: structuredClone(row.run),
      events: structuredClone(events.slice(-eventLimit)),
      truncated: events.length > eventLimit,
    };
  }

  async list(owner: number, query: ListQuery): Promise<Run[]> {
    const runs = [...this.rows.values()]
      .filter((r) => r.owner === owner)
      .map((r) => r.run)
      .reverse()
      .filter(
        (r) =>
          (!query.statuses || query.statuses.includes(r.status)) &&
          (!query.openOnly || !isFinished(r.status)) &&
          (query.repo === undefined || r.repo === query.repo) &&
          (query.parentId === undefined || r.parent_id === query.parentId),
      )
      .sort((a, b) => (a.updated_at > b.updated_at ? -1 : a.updated_at < b.updated_at ? 1 : 0));
    return structuredClone(runs.slice(0, query.limit));
  }
}
