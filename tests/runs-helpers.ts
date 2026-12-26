// Shared by tests/runs-*.test.ts: a D1-shaped adapter over node:sqlite (the real SQL runs, only the
// binding is stood in for), and both run stores behind one factory. Fictional data only (Snoozly Ltd).
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { RunStore } from "../src/core/runs/types.ts";
import { RUN_TOOLS } from "../src/core/run-tools.ts";
import type { ToolContext, ToolOutput } from "../src/core/types.ts";
import { InMemoryStore } from "../src/store/memory.ts";
import { D1RunStore, type D1Like, type D1Result, type D1Statement } from "../src/store/runs-d1.ts";
import { InMemoryRunStore } from "../src/store/runs-memory.ts";

/** Yield to the event loop a few times, so concurrent callers interleave as they would against D1. */
async function jitter(): Promise<void> {
  const ticks = Math.floor(Math.random() * 3);
  for (let i = 0; i <= ticks; i++) await new Promise((r) => setImmediate(r));
}

class SqliteStatement implements D1Statement {
  readonly db: DatabaseSync;
  readonly sql: string;
  readonly values: SQLInputValue[];
  constructor(db: DatabaseSync, sql: string, values: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.values = values;
  }
  bind(...values: unknown[]): SqliteStatement {
    // D1 refuses undefined and more than 100 bound values per statement.
    if (values.length > 100) throw new Error("too many bound values");
    if (values.includes(undefined)) throw new Error("D1_TYPE_ERROR: undefined cannot be bound");
    return new SqliteStatement(this.db, this.sql, values as SQLInputValue[]);
  }
  execute(): D1Result {
    return { results: this.db.prepare(this.sql).all(...this.values) as unknown[] };
  }
}

export class SqliteD1 implements D1Like {
  readonly db = new DatabaseSync(":memory:");
  batches = 0;
  /** SQL of every statement ever prepared, for the query-scoping test. */
  readonly seen: string[] = [];

  prepare(sql: string): SqliteStatement {
    this.seen.push(sql);
    return new SqliteStatement(this.db, sql);
  }

  /** One transaction, as D1's batch is. */
  async batch(statements: D1Statement[]): Promise<D1Result[]> {
    await jitter();
    this.batches++;
    this.db.exec("BEGIN");
    try {
      const out = statements.map((s) => (s as SqliteStatement).execute());
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}

export const STORES: { name: string; make: () => RunStore }[] = [
  { name: "in-memory store", make: () => new InMemoryRunStore() },
  { name: "D1 store on node:sqlite", make: () => new D1RunStore(new SqliteD1()) },
];

export interface Clock {
  set(iso: string): void;
  now(): Date;
}

export function clock(start = "2026-12-09T10:00:00.000Z"): Clock {
  let at = new Date(start);
  return { set: (iso) => void (at = new Date(iso)), now: () => at };
}

export function context(runs: RunStore | undefined, time: Clock = clock(), userId: number | null = 1001): ToolContext {
  return {
    store: new InMemoryStore(),
    actor: { client: "claude-work", user: "alex", ...(userId === null ? {} : { userId }) },
    now: () => time.now(),
    ...(runs ? { runs } : {}),
  };
}

export function call(ctx: ToolContext, name: string, input: Record<string, unknown> = {}): Promise<ToolOutput> {
  const def = RUN_TOOLS.find((t) => t.name === name);
  if (!def) throw new Error(`no tool ${name}`);
  return def.handler(ctx, input);
}
