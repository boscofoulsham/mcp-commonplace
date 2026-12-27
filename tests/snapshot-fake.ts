// What GitHub answers to the two snapshot queries of GitHubStore, from a full tree. The normal query gets no contents
// for the folders at the root, only for those it names, so a store that relied on more would fail. Fictional data only.
import { MEMORY_ROOTS } from "../src/core/paths.ts";
import { FULL_SNAPSHOT_QUERY, SNAPSHOT_QUERY } from "../src/store/github.ts";

export interface TreeNode {
  name: string;
  type: string;
  mode: number;
  /** For a blob, its object's oid; a tree gets one from its contents. */
  oid?: string;
  object: { entries?: TreeNode[]; oid?: string; text?: string | null; byteSize?: number; isBinary?: boolean; isTruncated?: boolean } | null;
}

/** An id that changes with anything inside. */
export const treeId = (entries: TreeNode[]): string => {
  let h = 7;
  for (const c of JSON.stringify(entries)) h = (Math.imul(h, 31) + c.codePointAt(0)!) | 0;
  return `tree${h >>> 0}`;
};

const withIds = (e: TreeNode): TreeNode => ({ ...e, oid: e.oid ?? (e.type === "tree" ? treeId(e.object?.entries ?? []) : (e.object?.oid ?? "")) });

/** What GitHub answers when asked whether paths are there: each is "<commit>:<path>". Null for another query. */
export function absentAnswer(query: string, variables: Record<string, string>, has: (path: string) => boolean): { data: unknown } | null {
  if (!query.startsWith("query MemoryAbsent")) return null;
  const asked = Object.entries(variables).filter(([k]) => /^p\d+$/.test(k));
  return { data: { repository: Object.fromEntries(asked.map(([k, v]) => [k, has(v.slice(v.indexOf(":") + 1)) ? { oid: "there" } : null])) } };
}

/** `later` is the tree the folders are read from, if the branch moved while GitHub answered. Null for another query. */
export function snapshotAnswer(query: string, variables: Record<string, string>, head: string, root: TreeNode[], later: TreeNode[] = root): { data: unknown } | null {
  const entries = root.map(withIds);
  if (query === FULL_SNAPSHOT_QUERY) return { data: { repository: { isEmpty: false, ref: { target: { oid: head, tree: { entries } } } } } };
  if (query !== SNAPSHOT_QUERY) return null;
  const branch = (variables.qualifiedName ?? "").replace("refs/heads/", "");
  const folder = (name: string): unknown => {
    const e = later.map(withIds).find((x) => x.name === name);
    if (!e || variables[name] !== `refs/heads/${branch}:${name}`) return null;
    return e.type === "tree" ? { oid: e.oid, entries: e.object?.entries ?? [] } : { oid: e.oid };
  };
  const bare = entries.map((e) => (e.type === "tree" ? { ...e, object: {} } : e));
  return { data: { repository: { isEmpty: false, ref: { target: { oid: head, tree: { entries: bare } } }, ...Object.fromEntries(MEMORY_ROOTS.map((r) => [r, folder(r)])) } } };
}
