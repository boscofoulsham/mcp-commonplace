// Keeps a VectorIndex in step with a set of RetrievalDocs. Runtime-agnostic (Node, Workers).
//
// Vector id = "<doc id>@<first 12 hex of the hash of the embedded text>". The id changes exactly when the
// embedded text changes, so "same id already present" means "same vector": unchanged lines are skipped, an
// edited line gets a new id and the old one is deleted. Editing one fact in a file never re-embeds the others.
import type { Embedder, RetrievalDeps, RetrievalDoc, VectorIndex, VectorRecord } from "../../core/types.ts";
import { contentHash, embeddingText } from "./text.ts";

/** Embeddings keyed by `${model}:${contentHash}`, so unchanged text is never embedded twice. */
export interface EmbeddingCache {
  get(key: string): Float32Array | undefined;
  set(key: string, vector: Float32Array): void;
}

export interface SyncOptions {
  cache?: EmbeddingCache;
  /** Texts per embed call. Default 32; the Workers AI embedder splits at 100 on its own. */
  batchSize?: number;
  /** Paths to scan for stale vectors even when no doc in `docs` belongs to them (deleted files). */
  knownPaths?: Iterable<string>;
  /** Count what would change without embedding, upserting or deleting anything. */
  dryRun?: boolean;
}

export interface SyncResult {
  /** Texts sent to the embedder. */
  embedded: number;
  /** Docs whose vector was already in the index or came from the cache. */
  reused: number;
  /** Vector ids removed because their doc no longer exists or its text changed. */
  deleted: number;
}

const PATH_PARALLELISM = 8;
const UPSERT_CHUNK = 200;

export function cacheKey(model: string, hash: string): string {
  return `${model}:${hash}`;
}

/** The index id for a doc given the hash of its embedded text. */
export function vectorId(doc: RetrievalDoc, hash: string): string {
  return `${doc.id}@${hash.slice(0, 12)}`;
}

interface Planned {
  doc: RetrievalDoc;
  text: string;
  hash: string;
  id: string;
}

async function plan(docs: RetrievalDoc[]): Promise<Planned[]> {
  return Promise.all(
    docs.map(async (doc) => {
      const text = embeddingText(doc);
      const hash = await contentHash(text);
      return { doc, text, hash, id: vectorId(doc, hash) };
    }),
  );
}

/** The vector ids that `docs` should have in an index; their signature says whether a path is up to date. */
export async function desiredVectorIds(docs: RetrievalDoc[]): Promise<string[]> {
  return (await plan(docs)).map((p) => p.id);
}

function groupByPath<T extends { path: string }>(items: T[]): Map<string, T[]> {
  const byPath = new Map<string, T[]>();
  for (const item of items) {
    const list = byPath.get(item.path);
    if (list) list.push(item);
    else byPath.set(item.path, [item]);
  }
  return byPath;
}

async function inChunks<T, R>(items: T[], size: number, fn: (chunk: T[]) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(await fn(items.slice(i, i + size)));
  return out;
}

export async function syncIndex(
  docs: RetrievalDoc[],
  embedder: Embedder,
  index: VectorIndex,
  opts: SyncOptions = {},
): Promise<SyncResult> {
  const batchSize = Math.max(1, opts.batchSize ?? 32);
  const planned = await plan(docs);
  const desiredByPath = groupByPath(planned.map((p) => ({ ...p, path: p.doc.path })));
  const paths = new Set<string>([...desiredByPath.keys(), ...(opts.knownPaths ?? [])]);

  // 1. Compare what the index holds with what should be there, path by path.
  const missing: Planned[] = [];
  const stale: string[] = [];
  let reused = 0;
  const pathList = [...paths];
  for (let i = 0; i < pathList.length; i += PATH_PARALLELISM) {
    await Promise.all(
      pathList.slice(i, i + PATH_PARALLELISM).map(async (path) => {
        const existing = new Set(await index.idsForPath(path));
        const wanted = desiredByPath.get(path) ?? [];
        const wantedIds = new Set(wanted.map((w) => w.id));
        for (const w of wanted) {
          if (existing.has(w.id)) reused++;
          else missing.push(w);
        }
        for (const id of existing) if (!wantedIds.has(id)) stale.push(id);
      }),
    );
  }

  // 2. Vectors for the missing docs: from the cache where possible, else one batched embed per `batchSize`.
  const vectors = new Map<string, Float32Array>();
  const toEmbed = new Map<string, string>();
  for (const m of missing) {
    const key = cacheKey(embedder.model, m.hash);
    const hit = opts.cache?.get(key);
    if (hit && hit.length === embedder.dimensions) vectors.set(key, hit);
    else toEmbed.set(key, m.text);
  }
  const cached = missing.filter((m) => vectors.has(cacheKey(embedder.model, m.hash))).length;
  const result: SyncResult = { embedded: toEmbed.size, reused: reused + cached, deleted: stale.length };
  if (opts.dryRun) return result;

  const entries = [...toEmbed];
  for (let i = 0; i < entries.length; i += batchSize) {
    const batch = entries.slice(i, i + batchSize);
    const out = await embedder.embed(
      batch.map(([, text]) => text),
      "passage",
    );
    if (out.length !== batch.length) {
      throw new Error(`embedder returned ${out.length} vectors for ${batch.length} texts`);
    }
    batch.forEach(([key], j) => {
      const vector = out[j] as Float32Array;
      vectors.set(key, vector);
      opts.cache?.set(key, vector);
    });
  }

  // 3. Upsert before deleting, so a search in between never sees a path with nothing indexed.
  const records: VectorRecord[] = missing.map((m) => ({
    id: m.id,
    values: vectors.get(cacheKey(embedder.model, m.hash)) as Float32Array,
    metadata: { path: m.doc.path, docId: m.doc.id, version: m.doc.version, contentHash: m.hash },
  }));
  await inChunks(records, UPSERT_CHUNK, (chunk) => index.upsert(chunk));
  if (stale.length > 0) await index.deleteByIds(stale);
  return result;
}

export type BuildDocs = (path: string, content: string, version: string) => RetrievalDoc[];

/**
 * The RetrievalDeps.onWrite hook: reindexes one file. Only lines whose embedded text changed are embedded;
 * a deleted file (content null) has all its vectors removed.
 */
export function createOnWrite(
  deps: { embedder: Embedder; index: VectorIndex; cache?: EmbeddingCache },
  buildDocs: BuildDocs,
): NonNullable<RetrievalDeps["onWrite"]> {
  return async ({ path, content, version }) => {
    const docs = content === null || version === null ? [] : buildDocs(path, content, version);
    await syncIndex(docs, deps.embedder, deps.index, { cache: deps.cache, knownPaths: [path] });
  };
}
