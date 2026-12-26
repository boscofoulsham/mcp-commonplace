// Saved documents and stored files that match the task. The brief names them, with the place to open,
// and never quotes them: a transcript is long, and what was said in it is not a fact the user recorded.
import { buildCorpus } from "../retrieval/index.ts";
import { entryKind, parseDocumentPath, parseFileMetaPath } from "../paths.ts";
import { readDocumentMeta } from "../documents.ts";
import { readFileMeta } from "../files.ts";
import type { RetrievalDoc, Snapshot } from "../types.ts";
import { oneLine } from "./lines.ts";
import type { ToRead } from "./types.ts";
import { looksLikeInjection } from "./untrusted.ts";
import { meaningful } from "./words.ts";

/** A document must match about this well, on the scale of the best match in all of memory, to be worth opening. */
const MATCH_FLOOR = 0.5;

/**
 * How well the title and description answer the task. Search gives these little weight, but a scan or a photo
 * has nothing else. They count when they share two telling words with the task, or one with the title.
 */
function cardMatch(doc: RetrievalDoc, asked: Set<string>, idf: (t: string) => number): number {
  const title = new Set(meaningful(doc.fileName));
  const shared = [...new Set([...title, ...meaningful(doc.description)])].filter((t) => asked.has(t));
  // A word no fact uses has no measured weight, and is as rare as a word can be.
  const weight = shared.reduce((n, t) => n + (idf(t) || 1), 0);
  return weight >= 1 && (shared.length >= 2 || shared.some((t) => title.has(t))) ? Math.min(0.95, MATCH_FLOOR + 0.1 * (weight - 1)) : 0;
}

/** Best match first, one entry per document or file. `match` comes from searches over everything in memory. */
export function documentsToRead(snapshot: Snapshot, now: Date, match: Map<RetrievalDoc, number>, said: string, idf: (t: string) => number): ToRead[] {
  const asked = new Set(meaningful(said));
  const cards = buildCorpus(snapshot, now).filter((d) => d.fileLevel && entryKind(d.path) !== "memory");
  const best = new Map<string, { doc: RetrievalDoc; value: number }>();
  for (const [doc, value] of [...match, ...cards.map((d) => [d, cardMatch(d, asked, idf)] as const)]) {
    const index = parseDocumentPath(doc.path) ? `${parseDocumentPath(doc.path)!.dir}/index.md` : parseFileMetaPath(doc.path)?.path;
    if (!index || value < MATCH_FLOOR) continue;
    const have = best.get(index);
    // Of equal matches a passage says where to start reading, and a title does not.
    if (!have || value > have.value || (value === have.value && have.doc.fileLevel)) best.set(index, { doc, value });
  }
  if (best.size === 0) return [];
  const files = new Map(snapshot.files.map((f) => [f.path, f]));
  return [...best]
    .sort(([a, x], [b, y]) => y.value - x.value || (a < b ? -1 : 1))
    .flatMap(([index, { doc }]) => {
      const file = files.get(index);
      const kind = parseDocumentPath(index) ? ("document" as const) : ("file" as const);
      const meta = file && (kind === "document" ? readDocumentMeta(file) : readFileMeta(file));
      if (!meta) return [];
      return [
        {
          kind,
          // Without quotes and brackets, a title cannot end early and add a source of its own.
          title: looksLikeInjection(meta.title) ? index : oneLine(meta.title, 120).replaceAll('"', "'").replaceAll("[", "(").replaceAll("]", ")"),
          description: looksLikeInjection(meta.description) ? "" : oneLine(meta.description, 200),
          path: kind === "document" ? doc.path : index,
          ...(kind === "document" && !doc.fileLevel ? { line: doc.line } : {}),
        },
      ];
    });
}

export function toReadLine(d: ToRead): string {
  const tool = d.kind === "document" ? "memory_read_document" : "memory_get_file";
  return `- "${d.title}"${d.description ? `: ${d.description}` : ""} [${d.path}${d.line ? `:${d.line}` : ""}, ${tool}]`;
}
