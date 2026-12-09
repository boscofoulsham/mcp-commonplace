// Deterministic dev/test split (DESIGN 7.5). The split is a pure function of the query id, so it
// never depends on file order, on who wrote the query, or on a human choosing "easy" queries for dev.
// Tuning may look at dev only; the README reports test.

export type Split = "dev" | "test";

/** Share of queries that land in dev, in percent. */
export const DEV_PERCENT = 30;

/** FNV-1a, 32 bit, over the UTF-8 bytes of the id: the same hash the line ids use, identical on every Node. */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(text)) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** dev when hash(id) mod 100 is below DEV_PERCENT, else test. */
export function splitOf(id: string): Split {
  return fnv1a(id) % 100 < DEV_PERCENT ? "dev" : "test";
}
