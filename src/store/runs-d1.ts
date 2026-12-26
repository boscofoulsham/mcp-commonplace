// RunStore on Cloudflare D1. Every statement is prepared with bound values, and every query is scoped
// by owner. Each write is one batch (a transaction): the status rules of core/runs/transitions.ts are
// written into the SQL, so there is no read-then-write gap for another agent to slip into and no retry
// loop. Events are their own rows, so concurrent writers can never overwrite each other's.
import { isFinished, requestedStatus } from "../core/runs/transitions.ts";
import {
  LIMITS_RUNS,
  type ApplyResult,
  type ListQuery,
  type NewEvent,
  type Run,
  type RunChange,
  type RunEvent,
  type RunStore,
  type Stamp,
} from "../core/runs/types.ts";

/** The part of D1Database used here (D1Database satisfies it; tests use node:sqlite). */
export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
}
export interface D1Result {
  results: unknown[];
}
export interface D1Like {
  prepare(sql: string): D1Statement;
  batch(statements: D1Statement[]): Promise<D1Result[]>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS runs (
     id TEXT PRIMARY KEY, owner INTEGER NOT NULL, title TEXT NOT NULL, repo TEXT, chat_url TEXT, agent TEXT,
     parent_id TEXT, status TEXT NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, needs TEXT,
     result TEXT, event_count INTEGER NOT NULL DEFAULT 0)`,
  "CREATE INDEX IF NOT EXISTS runs_by_updated ON runs (owner, updated_at)",
  "CREATE INDEX IF NOT EXISTS runs_by_status ON runs (owner, status, updated_at)",
  "CREATE INDEX IF NOT EXISTS runs_by_repo ON runs (owner, repo, updated_at)",
  "CREATE INDEX IF NOT EXISTS runs_by_parent ON runs (owner, parent_id, updated_at)",
  `CREATE TABLE IF NOT EXISTS run_events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL, owner INTEGER NOT NULL,
     at TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, data TEXT)`,
  "CREATE INDEX IF NOT EXISTS run_events_by_run ON run_events (owner, run_id, at, seq)",
];

/**
 * Databases whose tables are known to exist, for the life of the isolate. Only the finished fact is
 * kept, never the pending promise: in workerd a promise belongs to the request that made it, and if
 * that request ends early it never settles, which would block every later request that awaited it.
 * First calls that arrive together each run the same IF NOT EXISTS batch, which is harmless.
 */
const ready = new WeakSet<D1Like>();

interface Sql {
  text: string;
  values: unknown[];
}

const sql = (text: string, ...values: unknown[]): Sql => ({ text, values });

/** Joins pieces of a statement with their values, in order. */
function join(separator: string, parts: Sql[]): Sql {
  return { text: parts.map((p) => p.text).join(separator), values: parts.flatMap((p) => p.values) };
}

const json = (value: unknown): string | null => (value === null || value === undefined ? null : JSON.stringify(value));

const rowsOf = (result: D1Result) => result.results as Record<string, unknown>[];

function toRun(row: Record<string, unknown>): Run {
  return {
    id: row.id as string,
    title: row.title as string,
    repo: row.repo as string | null,
    chat_url: row.chat_url as string | null,
    agent: row.agent as string | null,
    parent_id: row.parent_id as string | null,
    status: row.status as Run["status"],
    started_at: row.started_at as string,
    updated_at: row.updated_at as string,
    needs: row.needs === null ? null : (JSON.parse(row.needs as string) as Run["needs"]),
    result: row.result as string | null,
  };
}

function toEvent(row: Record<string, unknown>): RunEvent {
  return {
    id: row.id as string,
    run_id: row.run_id as string,
    at: row.at as string,
    kind: row.kind as RunEvent["kind"],
    text: row.text as string | null,
    data: row.data === null ? null : (JSON.parse(row.data as string) as RunEvent["data"]),
  };
}

/** WHERE conditions under which the change is allowed, over the row as it was (see refusal()). */
function allowed(change: RunChange): Sql {
  const status = requestedStatus(change);
  const open = "status NOT IN ('done','failed')";
  const parts: Sql[] = [];
  if (status !== null && !(status === "running" && !change.finish)) parts.push(sql(`(${open} OR status = ?)`, status));
  if (change.finish) parts.push(sql(`(${open} OR result IS NULL OR result = ?)`, change.finish.result));
  return parts.length ? join(" AND ", parts) : sql("1");
}

/** The run had already finished exactly so (see isRepeatFinish()). */
function repeated(change: RunChange): Sql {
  return change.finish ? sql("(status = ? AND result IS ?)", change.finish.status, change.finish.result) : sql("0");
}

function identicalEvent(owner: number, id: string, event: NewEvent): Sql {
  return sql(
    "FROM run_events WHERE owner = ? AND run_id = ? AND kind = ? AND text IS ? AND data IS ?",
    owner,
    id,
    event.kind,
    event.text,
    json(event.data),
  );
}

/** Room for one more event, or a repeated finish whose event is already there. */
function room(owner: number, id: string, change: RunChange): Sql {
  if (!change.event) return sql("1");
  const same = identicalEvent(owner, id, change.event);
  const done = repeated(change);
  return sql(
    `(event_count < ? OR (${done.text} AND EXISTS (SELECT 1 ${same.text})))`,
    LIMITS_RUNS.maxEventsPerRun,
    ...done.values,
    ...same.values,
  );
}

export class D1RunStore implements RunStore {
  private readonly db: D1Like;

  constructor(db: D1Like) {
    this.db = db;
  }

  private prepare(q: Sql): D1Statement {
    const statement = this.db.prepare(q.text);
    return q.values.length ? statement.bind(...q.values) : statement;
  }

  private async batch(queries: Sql[]): Promise<D1Result[]> {
    if (!ready.has(this.db)) {
      await this.db.batch(SCHEMA.map((text) => this.db.prepare(text)));
      ready.add(this.db);
    }
    return this.db.batch(queries.map((q) => this.prepare(q)));
  }

  async create(owner: number, run: Run): Promise<boolean> {
    const values = [
      run.id,
      owner,
      run.title,
      run.repo,
      run.chat_url,
      run.agent,
      run.parent_id,
      run.status,
      run.started_at,
      run.updated_at,
      json(run.needs),
      run.result,
    ];
    const [inserted] = await this.batch([
      sql(
        `INSERT INTO runs (id, owner, title, repo, chat_url, agent, parent_id, status, started_at, updated_at, needs, result)
         SELECT ${values.map(() => "?").join(", ")}
         WHERE ? IS NULL OR EXISTS (SELECT 1 FROM runs WHERE owner = ? AND id = ?)
         RETURNING id`,
        ...values,
        run.parent_id,
        owner,
        run.parent_id,
      ),
    ]);
    return inserted!.results.length > 0;
  }

  async apply(owner: number, id: string, change: RunChange, stamp: Stamp): Promise<ApplyResult> {
    const status = requestedStatus(change);
    const guard = join(" AND ", [sql("owner = ? AND id = ?", owner, id), allowed(change), room(owner, id, change)]);
    const newStatus = sql("COALESCE(?, status)", status);
    const queries: Sql[] = [];

    // 1. The event, judged against the run as it is before the update.
    if (change.event) {
      const { kind, text, data } = change.event;
      const same = identicalEvent(owner, id, change.event);
      const done = repeated(change);
      queries.push(
        sql(
          `INSERT INTO run_events (id, run_id, owner, at, kind, text, data)
           SELECT ?, id, owner, ?, ?, ?, ? FROM runs
           WHERE ${guard.text} AND NOT (${done.text} AND EXISTS (SELECT 1 ${same.text}))`,
          stamp.eventId,
          stamp.now,
          kind,
          text,
          json(data),
          ...guard.values,
          ...done.values,
          ...same.values,
        ),
      );
    }

    // 2. The run. Every expression on the right sees the old row.
    const sets: Sql[] = [];
    for (const column of ["title", "repo", "chat_url", "agent"] as const) {
      if (change[column] !== undefined) sets.push(sql(`${column} = ?`, change[column]));
    }
    sets.push(sql(`status = ${newStatus.text}`, ...newStatus.values));
    sets.push(
      change.needs === undefined
        ? sql(`needs = CASE WHEN ${newStatus.text} = 'needs_you' THEN needs END`, ...newStatus.values)
        : sql(`needs = CASE WHEN ${newStatus.text} = 'needs_you' THEN ? END`, ...newStatus.values, json(change.needs)),
    );
    if (change.finish) sets.push(sql("result = ?", change.finish.result));
    else if (status !== null && !isFinished(status)) sets.push(sql("result = NULL"));
    const done = repeated(change);
    sets.push(
      sql(
        `updated_at = CASE WHEN ${done.text} AND NOT EXISTS (SELECT 1 FROM run_events WHERE id = ? AND owner = ?) THEN updated_at
           ELSE MAX(updated_at, ?) END`,
        ...done.values,
        stamp.eventId,
        owner,
        stamp.now,
      ),
    );
    if (change.event) sets.push(sql("event_count = event_count + (SELECT COUNT(*) FROM run_events WHERE id = ? AND owner = ?)", stamp.eventId, owner));
    const set = join(", ", sets);
    queries.push(sql(`UPDATE runs SET ${set.text} WHERE ${guard.text} RETURNING id`, ...set.values, ...guard.values));

    // 3. What is there now, in the same transaction.
    queries.push(sql("SELECT * FROM runs WHERE owner = ? AND id = ?", owner, id));
    if (change.event) {
      const same = identicalEvent(owner, id, change.event);
      queries.push(
        sql("SELECT * FROM run_events WHERE owner = ? AND id = ?", owner, stamp.eventId),
        sql(`SELECT * ${same.text} ORDER BY seq LIMIT 1`, ...same.values),
      );
    }

    const results = await this.batch(queries);
    const at = change.event ? 1 : 0;
    const applied = results[at]!.results.length > 0;
    const row = rowsOf(results[at + 1]!)[0];
    const eventRow = change.event ? (rowsOf(results[at + 2]!)[0] ?? rowsOf(results[at + 3]!)[0]) : undefined;
    return { applied, run: row ? toRun(row) : null, event: applied && eventRow ? toEvent(eventRow) : null };
  }

  async get(owner: number, id: string, eventLimit: number): Promise<{ run: Run; events: RunEvent[]; truncated: boolean } | null> {
    const [runs, events] = await this.batch([
      sql("SELECT * FROM runs WHERE owner = ? AND id = ?", owner, id),
      sql("SELECT * FROM run_events WHERE owner = ? AND run_id = ? ORDER BY at DESC, seq DESC LIMIT ?", owner, id, eventLimit + 1),
    ]);
    const row = rowsOf(runs!)[0];
    if (!row) return null;
    return {
      run: toRun(row),
      events: rowsOf(events!).slice(0, eventLimit).reverse().map(toEvent),
      truncated: events!.results.length > eventLimit,
    };
  }

  async list(owner: number, query: ListQuery): Promise<Run[]> {
    const where: Sql[] = [sql("owner = ?", owner)];
    if (query.statuses) where.push(sql(`status IN (${query.statuses.map(() => "?").join(", ")})`, ...query.statuses));
    if (query.openOnly) where.push(sql("status NOT IN ('done','failed')"));
    if (query.repo !== undefined) where.push(sql("repo = ?", query.repo));
    if (query.parentId !== undefined) where.push(sql("parent_id = ?", query.parentId));
    const w = join(" AND ", where);
    const [rows] = await this.batch([
      sql(`SELECT * FROM runs WHERE ${w.text} ORDER BY updated_at DESC, rowid DESC LIMIT ?`, ...w.values, query.limit),
    ]);
    return rowsOf(rows!).map(toRun);
  }
}
