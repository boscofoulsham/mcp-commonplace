// Dense channel (DESIGN 7.4): embed the query, ask the vector index for nearest neighbours, and map
// the hits back to the docs of the corpus being searched.
import type { Embedder, RetrievalDoc, Retriever, VectorIndex } from "../types.ts";

/**
 * Hits fetched per requested result. Index entries can point at docs the corpus no longer holds
 * (a line edited since the last reindex) or that the temporal filter removed, so ask for more.
 */
export const DENSE_OVERFETCH = 3;
/** Upper bound on the over-fetch: Vectorize answers at most 100 matches per query. */
export const DENSE_FETCH_CAP = 100;

const docMaps = new WeakMap<RetrievalDoc[], Map<string, RetrievalDoc>>();

function docMap(corpus: RetrievalDoc[]): Map<string, RetrievalDoc> {
  let m = docMaps.get(corpus);
  if (!m) {
    m = new Map(corpus.map((d) => [d.id, d]));
    docMaps.set(corpus, m);
  }
  return m;
}

export class DenseRetriever implements Retriever {
  readonly name = "dense" as const;
  private readonly embedder: Embedder;
  private readonly index: VectorIndex;
  private readonly pathPrefix: string | undefined;

  constructor(embedder: Embedder, index: VectorIndex, opts: { pathPrefix?: string } = {}) {
    this.embedder = embedder;
    this.index = index;
    this.pathPrefix = opts.pathPrefix || undefined;
  }

  /**
   * At most `k` corpus docs, best first, scored by the index's cosine similarity. Hits whose docId
   * is not in `corpus` are skipped, and a doc indexed under several file versions counts once (its
   * best hit). Embedder and index errors propagate: searchMemory turns them into a lexical fallback.
   */
  async retrieve(query: string, corpus: RetrievalDoc[], k: number): Promise<{ doc: RetrievalDoc; score: number }[]> {
    if (query.trim().length === 0) return [];
    return (await this.retrieveAll([query], corpus, k))[0] ?? [];
  }

  /** retrieve for several phrasings: one embedding call for all of them, then one index query each, in parallel. */
  async retrieveAll(queries: string[], corpus: RetrievalDoc[], k: number): Promise<{ doc: RetrievalDoc; score: number }[][]> {
    if (k <= 0 || corpus.length === 0) return queries.map(() => []);
    const vectors = await this.embedder.embed(queries, "query");
    const bad = vectors.find((v) => v.length !== this.embedder.dimensions);
    if (vectors.length !== queries.length || bad) {
      throw new Error(`The embedder returned ${vectors.length} vector(s) of length ${(bad ?? vectors[0])?.length ?? 0}; expected ${queries.length} of ${this.embedder.dimensions}.`);
    }
    return Promise.all(vectors.map((v) => this.nearest(v, corpus, k)));
  }

  private async nearest(vector: Float32Array, corpus: RetrievalDoc[], k: number): Promise<{ doc: RetrievalDoc; score: number }[]> {
    const topK = Math.max(k, Math.min(k * DENSE_OVERFETCH, DENSE_FETCH_CAP));
    const hits = await this.index.query(vector, topK, this.pathPrefix ? { pathPrefix: this.pathPrefix } : undefined);
    const byId = docMap(corpus);
    const out: { doc: RetrievalDoc; score: number }[] = [];
    const seen = new Set<string>();
    for (const h of hits) {
      const doc = byId.get(h.docId);
      if (!doc || seen.has(doc.id) || !Number.isFinite(h.score)) continue;
      seen.add(doc.id);
      out.push({ doc, score: h.score });
      if (out.length >= k) break;
    }
    return out;
  }
}
