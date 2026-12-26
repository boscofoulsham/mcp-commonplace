// What the retrieval corpus drops because search does not need it, but a reader does: the full
// heading path above a line, wrapped lines that belong to a bullet, and code blocks.
import { bodyStartLine, FENCE, HEADING, LIST_ITEM } from "../format.ts";

export interface CodeBlock {
  from: number;
  to: number;
  /** False when the fence is never closed: every line after it is then inside the block. */
  closed: boolean;
  text: string;
}

export interface SourceNotes {
  /** Headings above each body line, outermost first, one array per heading. A line under none is absent. */
  headings: Map<number, string[]>;
  /** By the line of a bullet: the indented lines below it that carry on its sentence. */
  wrapped: Map<number, { line: number; text: string }[]>;
  blocks: CodeBlock[];
}

const INDENTED = /^(?: {2,}|\t)/;

function withoutComment(text: string): string {
  const t = text.trim();
  return t.endsWith("-->") && t.includes("<!--") ? t.slice(0, t.lastIndexOf("<!--")).trim() : t;
}

export function readSource(content: string): SourceNotes {
  const start = bodyStartLine(content);
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const out: SourceNotes = { headings: new Map(), wrapped: new Map(), blocks: [] };
  let path: { level: number; text: string }[] = [];
  let names: string[] = [];
  let bullet = 0;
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
      bullet = 0;
      continue;
    }
    if (fence || !raw.trim()) continue;
    const h = HEADING.exec(raw);
    if (h) {
      const level = h[1]!.length;
      path = [...path.filter((p) => p.level < level), ...(h[2] ? [{ level, text: h[2] }] : [])];
      names = path.map((p) => p.text);
      bullet = 0;
      continue;
    }
    if (names.length > 0) out.headings.set(n, names);
    if (LIST_ITEM.test(raw)) bullet = n;
    else if (bullet && INDENTED.test(raw)) {
      const tail = out.wrapped.get(bullet) ?? [];
      tail.push({ line: n, text: withoutComment(raw) });
      out.wrapped.set(bullet, tail);
    } else bullet = 0;
  }
  if (fence) {
    let last = lines.length;
    while (last > fence && !lines[last - 1]!.trim()) last--;
    block(last, false);
  }
  return out;
}
