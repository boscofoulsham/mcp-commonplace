// Text that gets embedded, and its hash. Runtime-agnostic: the Worker and Node build byte-identical
// strings, so a vector made in one runtime matches a vector made in the other (DESIGN 7.4).
import { contextOf, placeOf } from "../../core/retrieval/corpus.ts";
import type { RetrievalDoc } from "../../core/types.ts";

/** bge-small-en-v1.5 model card: the instruction for short queries searching longer passages. Passages get no prefix. */
export const QUERY_INSTRUCTION = "Represent this sentence for searching relevant passages: ";

/** The model reads at most 512 tokens; 2000 characters (the line limit) is roughly that, so cut anything longer. */
const MAX_EMBED_CHARS = 2000;

/**
 * What gets embedded for a doc: the file name (after its project's folder name), nearest heading and the file's description, then the fact. The
 * description often holds the everyday word a question uses where the line has only a name; adding it gave the
 * largest gain of the v3 experiments on the dev split (docs/retrieval-v3.md). It is part of the text, so a changed
 * description re-embeds the file's lines.
 */
export function embeddingText(doc: RetrievalDoc): string {
  const context = contextOf(doc);
  const place = placeOf(doc);
  if (!context) return embeddingTextV2({ ...doc, fileName: place });
  const text = `${doc.section ? `${place} > ${doc.section}` : place} (${context}): ${doc.text}`;
  return text.length > MAX_EMBED_CHARS ? text.slice(0, MAX_EMBED_CHARS) : text;
}

/**
 * What v2 embedded, kept so the benchmark can still measure its dense and hybrid rows: a short context prefix (file name, nearest heading) plus the fact, so
 * "launches in March" is embedded knowing it came from the Snoozly file. File-level docs also carry their aliases,
 * which is how "the sleep app" finds a file called Snoozly.
 */
export function embeddingTextV2(doc: RetrievalDoc): string {
  const where = doc.section ? `${doc.fileName} > ${doc.section}` : doc.fileName;
  let text = `${where}: ${doc.text}`;
  if (doc.fileLevel && doc.aliases.length > 0) text += ` (also known as ${doc.aliases.join(", ")})`;
  return text.length > MAX_EMBED_CHARS ? text.slice(0, MAX_EMBED_CHARS) : text;
}

/** The text actually sent to the embedder for a search query. */
export function queryText(query: string): string {
  return QUERY_INSTRUCTION + query;
}

/** SHA-256 as lowercase hex over the UTF-8 bytes. crypto.subtle exists in Node 22 and in Workers. */
export async function contentHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Scales a vector to unit length (a zero vector is returned unchanged). Idempotent on normalised input. */
export function normalise(v: ArrayLike<number>): Float32Array {
  const out = new Float32Array(v.length);
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += (v[i] as number) ** 2;
  const norm = Math.sqrt(sum);
  for (let i = 0; i < v.length; i++) out[i] = norm === 0 ? 0 : (v[i] as number) / norm;
  return out;
}
