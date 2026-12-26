// What the retrieval corpus drops because search does not need it, but a reader does: the full
// heading path above a line, wrapped lines that belong to a bullet, and code blocks.
import { bodyStartLine, factLineMeta, FENCE, HEADING, startsItem, wrappedLines, type FactMeta } from "../format.ts";

export interface CodeBlock {
  from: number;
  to: number;
  /** False when the fence is never closed: every line after it is then inside the block. */
  closed: boolean;
  text: string;
}

/** The indented lines that carry on the sentence of a bullet. */
export interface Tail {
  lines: number[];
  text: string;
  /** Metadata written at the end of the sentence, when the bullet's own line has none. */
  meta: FactMeta;
}

export interface SourceNotes {
  /** Headings above each body line, outermost first, one array per heading. A line under none is absent. */
  headings: Map<number, string[]>;
  /** By the line of the bullet. */
  tails: Map<number, Tail>;
  /** Lines that belong to a replaced line above the one they stand under. */
  moved: Set<number>;
  blocks: CodeBlock[];
}

function withoutComment(text: string): string {
  const t = text.trim();
  return t.endsWith("-->") && t.includes("<!--") ? t.slice(0, t.lastIndexOf("<!--")).trim() : t;
}

/**
 * memory_supersede used to put the new line straight under the old bullet, before the old bullet's
 * wrapped lines. So lines under a replacement that directly follows what it replaced belong to that.
 */
function ownerOf(items: { line: number; meta: FactMeta }[]): number {
  let i = items.length - 1;
  while (i > 0 && items[i]!.line === items[i - 1]!.line + 1 && items[i]!.meta.supersedes && items[i - 1]!.meta.superseded_by) i--;
  return items[i]!.line;
}

export function readSource(content: string): SourceNotes {
  const start = bodyStartLine(content);
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const out: SourceNotes = { headings: new Map(), tails: new Map(), moved: new Set(), blocks: [] };
  let path: { level: number; text: string }[] = [];
  let names: string[] = [];
  const items: { line: number; meta: FactMeta }[] = [];
  let fence = 0;
  const block = (to: number, closed: boolean): void => {
    const text = lines.slice(fence, closed ? to - 1 : to).join("\n");
    if (text.trim()) out.blocks.push({ from: fence, to, closed, text });
    fence = 0;
  };
  for (let n = start; n <= lines.length; n++) {
    const raw = lines[n - 1]!;
    if (FENCE.test(raw)) {
      if (fence) block(n, true);
      else fence = n;
      continue;
    }
    if (fence || !raw.trim()) continue;
    const h = HEADING.exec(raw);
    if (h) {
      const level = h[1]!.length;
      path = [...path.filter((p) => p.level < level), ...(h[2] ? [{ level, text: h[2] }] : [])];
      names = path.map((p) => p.text);
      continue;
    }
    if (names.length > 0) out.headings.set(n, names);
    if (!startsItem(raw)) continue;
    const meta = factLineMeta(raw);
    items.push({ line: n, meta });
    const more = wrappedLines(lines, n - 1).map((i) => i + 1);
    if (more.length === 0) continue;
    const owner = ownerOf(items);
    if (owner !== n) for (const line of more) out.moved.add(line);
    out.tails.set(owner, {
      lines: more,
      text: more.map((line) => withoutComment(lines[line - 1]!)).join(" "),
      meta: Object.keys(meta).length === 0 ? factLineMeta(lines[more.at(-1)! - 1]!) : {},
    });
    n = more.at(-1)!;
  }
  if (fence) {
    let last = lines.length;
    while (last > fence && !lines[last - 1]!.trim()) last--;
    block(last, false);
  }
  return out;
}
