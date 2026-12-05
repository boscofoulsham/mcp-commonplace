// Small TTL cache for snapshots (DESIGN 2.5: cached for 30 seconds, dropped after any write).
// Runtime-agnostic: no Workers or Node imports.
//
// A generation counter guards against a race: a snapshot that started before a write must not
// be stored after the write has cleared the cache, or readers would see stale memory.

export class TtlCache<V> {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, { value: V; expiresAt: number }>();
  private gen = 0;

  constructor(ttlMs: number, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  /** Changes on every clear(); pass the value read before a fetch to set(). */
  get generation(): number {
    return this.gen;
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  /** Stores the value unless the cache was cleared since `generation` was read. */
  set(key: string, value: V, generation: number = this.gen): void {
    if (this.ttlMs <= 0 || generation !== this.gen) return;
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
  }

  clear(): void {
    this.entries.clear();
    this.gen += 1;
  }
}
