// The query string of GET /api/runs, shared by the Worker and the local fake server.
import { LIMITS_RUNS as L, RUN_STATUSES, type ListQuery, type RunStatus } from "./types.ts";

/** The query string as a list query, or a message saying what is wrong. Empty values count as absent. */
export function listQuery(params: URLSearchParams): ListQuery | string {
  const value = (name: string) => params.get(name) || undefined;
  const query: ListQuery = { limit: L.defaultListLimit };
  const statuses = params
    .getAll("status")
    .flatMap((s) => s.split(","))
    .filter((s) => s !== "");
  if (statuses.length > 0) {
    if (statuses.some((s) => !(RUN_STATUSES as readonly string[]).includes(s))) return `status must be one of ${RUN_STATUSES.join(", ")}.`;
    query.statuses = [...new Set(statuses as RunStatus[])];
  }
  const openOnly = value("open_only");
  if (openOnly !== undefined) {
    if (!["true", "false", "1", "0"].includes(openOnly)) return "open_only must be true or false.";
    if (openOnly === "true" || openOnly === "1") query.openOnly = true;
  }
  const limit = value("limit");
  if (limit !== undefined) {
    const n = /^[0-9]{1,4}$/.test(limit) ? Number(limit) : 0;
    if (n < 1 || n > L.maxListLimit) return `limit must be a whole number from 1 to ${L.maxListLimit}.`;
    query.limit = n;
  }
  const repo = value("repo");
  if (repo !== undefined) query.repo = repo;
  const parent = value("parent_id");
  if (parent !== undefined) query.parentId = parent;
  return query;
}
