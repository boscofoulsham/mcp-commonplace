// What the retrieval corpus drops because search does not need it, but a reader does: the full
// heading path above a line, wrapped lines that belong to a bullet, and code blocks.
import { bodyStartLine, factLineMeta, FENCE, HEADING, parseFactLine, startsItem, wrappedLines, type FactMeta } from "../format.ts";
import type { FactLine } from "../types.ts";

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
  /**
   * The replaced line right above the bullet. memory_supersede used to put the new line between the old one and its
   * wrapped lines, so the text may be the old line's. Nothing in the file can tell, so it is only a mark.
   */
  mayBelongTo?: number;
}

export interface SourceNotes {
  /** Headings above each body line, outermost first, one array per heading. A line under none is absent. */
  headings: Map<number, string[]>;
  /** By the line of the bullet. */
  tails: Map<number, Tail>;
  /** Text without an indent directly under a bullet: the end of its sentence, or something new. */
  under: Set<number>;
  /** Text that is no bullet or numbered item: a label over a list, or a paragraph. */
  loose: Set<number>;
  blocks: CodeBlock[];
}

/** A line's text without its metadata comment. */
export function withoutMeta(text: string): string {
  const t = text.trim();
  return Object.keys(factLineMeta(t)).length > 0 ? t.slice(0, t.indexOf("<!--")).trim() : t;
}

const TAGGED_NUMBER = /^\s*\d{1,9}[.)]\s+(?=\[(?:stated|inferred|observed)\])/i;

/** "1. [stated] ..." read as the bullet it stands for; null for any other line. The parser only knows bullets. */
export function numberedFact(raw: string, line: number): FactLine | null {
  const m = TAGGED_NUMBER.exec(raw);
  return m && parseFactLine(raw.slice(m[0].length), line);
}

/** Whether `line` replaced the fact on the line above it. */
function replacesAbove(above: string, line: string): boolean {
  const [old, now] = [above, line].map((l) => numberedFact(l, 0) ?? parseFactLine(l, 0));
  return !!old && !!now && (now.supersedes === old.id || old.supersededBy === now.id);
}

export function readSource(content: string): SourceNotes {
  const start = bodyStartLine(content);
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const out: SourceNotes = { headings: new Map(), tails: new Map(), under: new Set(), loose: new Set(), blocks: [] };
  let path: { level: number; text: string }[] = [];
  let names: string[] = [];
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
    if (!startsItem(raw)) {
      out.loose.add(n);
      if (n > start && startsItem(lines[n - 2]!)) out.under.add(n);
      continue;
    }
    const meta = factLineMeta(raw);
    const more = wrappedLines(lines, n - 1).map((i) => i + 1);
    if (more.length === 0) continue;
    out.tails.set(n, {
      lines: more,
      text: more.map((line) => withoutMeta(lines[line - 1]!)).join(" "),
      meta: Object.keys(meta).length === 0 ? factLineMeta(lines[more.at(-1)! - 1]!) : {},
      ...(n > start && replacesAbove(lines[n - 2]!, raw) ? { mayBelongTo: n - 1 } : {}),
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
