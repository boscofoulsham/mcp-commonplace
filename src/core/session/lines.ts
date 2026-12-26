// Line-level edits to memory files. A save never rewrites a file: it changes, adds or (when undone) removes single
// lines and keeps every other byte, so the record of a change is small and undo can restore the file exactly.
import { withoutMeta } from "../brief/source.ts";
import { bodyStartLine, computeLineId, droppedCommentWords, FENCE, formatFactLine, itemEnd, parseFactLine, parseMemoryFile, startsItem, textBelow, wrappedLines } from "../format.ts";
import type { FactLine } from "../types.ts";

/** One changed line. `old` null means it was added, `new` null that it was removed, both equal that the change relies on it. */
export interface LineChange {
  /** 1-based line in the file after the change; for a removed line, where it would be. */
  line: number;
  old: string | null;
  new: string | null;
  /** A frontmatter line: put back only when the file has not been touched since. */
  meta?: true;
  /** For a removed line: the line before it, to find its place in a file that has moved on. */
  prev?: string;
}

interface Row {
  raw: string | null;
  /** The line as it was before the change; null for a new line. */
  was: string | null;
  meta?: true;
  relies?: true;
}

/** Facts of a file without reading its YAML, which costs more than all the fact lines together. Line numbers match the file. */
export function factsOf(content: string): FactLine[] {
  const start = bodyStartLine(content);
  if (start === 1) return parseMemoryFile(content).facts;
  const lines = content.split("\n");
  return parseMemoryFile("\n".repeat(start - 1) + lines.slice(start - 1).join("\n")).facts;
}

/** A fact line with the rest of its bullet. The parser reads only the first line. */
export interface Bullet {
  /** The sentence: the first line and the indented lines that carry it on. */
  sentence: string;
  /** The sentence and everything else indented below it, such as sub-items, one per line. */
  whole: string;
  /** The last line of the bullet, 1-based. */
  end: number;
  /** There is more text below the first line, so the first line alone may not say what the bullet says. */
  more: boolean;
  /** Text without an indent directly below the bullet: the end of the sentence, or a label for what follows. */
  below?: string;
}

/** The bullet a fact line starts; `lines` are the file's lines without line endings. */
export function bulletAt(lines: readonly string[], fact: FactLine): Bullet {
  const index = fact.line - 1;
  if (!textBelow(lines, index)) return { sentence: fact.text, whole: fact.text, end: fact.line, more: false };
  const end = itemEnd(lines, index);
  const tail = wrappedLines(lines, index).filter((i) => i < end);
  const sentence = [fact.text, ...tail.map((i) => withoutMeta(lines[i]!))].join(" ");
  const rest = lines.slice((tail.at(-1) ?? index) + 1, end).filter((l) => l.trim());
  const next = lines[end] ?? "";
  // textBelow on the last line says whether what follows without an indent can belong to it.
  const under = next.trim() && !startsItem(next) && textBelow([fact.raw, next], 0);
  return { sentence, whole: [sentence, ...rest.map(withoutMeta)].join("\n"), end, more: true, ...(under ? { below: next.trim() } : {}) };
}

/** Name and aliases as written on plain one-line fields; anything fancier falls back to the YAML parser. */
export function headOf(content: string): { name: string; aliases: string[] } {
  const start = bodyStartLine(content);
  const out = { name: "", aliases: [] as string[] };
  if (start === 1) return out;
  const parsed = (): typeof out => {
    const { name, aliases } = parseMemoryFile(content).frontmatter;
    return { name, aliases };
  };
  const plain = (v: string): string | null => {
    const s = v.trim();
    const q = /^"([^"\\]*)"$|^'([^']*)'$/.exec(s);
    if (q) return q[1] ?? q[2] ?? "";
    return /^[[{&*!|>%@`"']/.test(s) || /\s#|:\s/.test(s) ? null : s;
  };
  for (const raw of content.split("\n", start - 1)) {
    const m = /^(name|aliases):(.*)$/.exec(raw.replace(/\r$/, ""));
    if (!m) continue;
    const value = m[2]!.trim();
    if (m[1] === "name") {
      const v = plain(value);
      if (v === null) return parsed();
      out.name = v;
      continue;
    }
    const list = /^\[(.*)\]$/.exec(value);
    const parts = list ? (list[1]!.trim() === "" ? [] : list[1]!.split(",").map(plain)) : null;
    if (!parts || parts.some((p) => p === null)) return parsed();
    out.aliases = parts as string[];
  }
  return out;
}

/** The text without what never matters: case, spacing, the final full stop and curly quotes. Everything else counts. */
export const plainText = (s: string): string => s.trim().replace(/\s+/g, " ").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s?\.$/, "").toLowerCase();

/** The line rewritten as closed on `until` and replaced by `by`. Null when its comment holds words the rewrite would lose. */
export function closedLine(fact: FactLine, until: string, by: string, key?: string): string | null {
  if (!fact.tag || droppedCommentWords(fact.raw)) return null;
  return rewriteFact(fact, { until, superseded_by: by, ...(key ? { key } : {}) });
}

/** The line with some of its tag or metadata changed; its id, indent and every other field stay. */
export function rewriteFact(fact: FactLine, change: { tag?: FactLine["tag"]; key?: string; from?: string; until?: string; supersedes?: string; superseded_by?: string }): string {
  const explicit = parseFactLine(fact.raw, 1)?.id;
  // A repeated line gets "-2" from its position; write it down, so other lines can point at it whatever moves.
  const id = fact.id !== computeLineId(fact.text, fact.at) || (explicit !== undefined && explicit !== fact.id) ? fact.id : undefined;
  const key = change.key ?? fact.key;
  const from = change.from ?? fact.from;
  const until = change.until ?? fact.until;
  const supersedes = change.supersedes ?? fact.supersedes;
  const by = change.superseded_by ?? fact.supersededBy;
  return (
    (/^\s*/.exec(fact.raw)?.[0] ?? "") +
    formatFactLine(fact.text, change.tag ?? fact.tag ?? "stated", {
      by: fact.by ?? "",
      at: fact.at ?? "",
      ...(id ? { id } : {}),
      ...(key ? { key } : {}),
      ...(from ? { from } : {}),
      ...(until ? { until } : {}),
      ...(supersedes ? { supersedes } : {}),
      ...(by ? { superseded_by: by } : {}),
    })
  );
}

/** Where a new line goes: the index after the last line of the main content, and that of the "## History" section or the end. */
export function appendIndex(rows: readonly string[], first: number): { at: number; end: number } {
  let end = rows.length;
  let fence = false;
  for (let i = first; i < rows.length; i++) {
    if (FENCE.test(rows[i]!)) fence = !fence;
    else if (!fence && /^\s{0,3}#{1,6}\s+history\s*#*\s*$/i.test(rows[i]!)) {
      end = i;
      break;
    }
  }
  let at = end;
  while (at > first && rows[at - 1]!.trim() === "") at--;
  return { at, end };
}

/** A memory file being edited, line by line. */
export class Draft {
  readonly path: string;
  /** Content before the change; null for a file the change creates. */
  readonly before: string | null;
  private rows: Row[];
  private parsed: FactLine[] | undefined;
  private readonly crlf: boolean;
  /** Some rows are lines that were removed, so row numbers are not line numbers. */
  private gaps = false;
  /** The last line had no line ending, so in a CRLF file it gets one once another line follows. */
  private open: Row | undefined;

  constructor(path: string, before: string | null, initial = "") {
    this.path = path;
    this.before = before;
    const metaLines = before === null ? bodyStartLine(initial) - 1 : 0;
    this.rows = (before ?? initial).split("\n").map((raw, i) => ({ raw, was: before === null ? null : raw, ...(i < metaLines ? { meta: true as const } : {}) }));
    this.crlf = before !== null && /\r\n/.test(before);
    const last = this.rows.at(-1)!;
    if (last.raw !== "" && !last.raw!.endsWith("\r")) this.open = last;
  }

  get content(): string {
    return this.rows.filter((r) => r.raw !== null).map((r) => r.raw).join("\n");
  }

  get changed(): boolean {
    return this.before === null ? this.facts().length > 0 : this.rows.some((r) => r.raw !== r.was);
  }

  facts(): FactLine[] {
    this.parsed ??= factsOf(this.content);
    return this.parsed;
  }

  /** Returns a function that puts the draft back as it is now. */
  checkpoint(): () => void {
    const rows = this.rows.map((r) => ({ ...r }));
    const open = this.open && this.rows.indexOf(this.open);
    const gaps = this.gaps;
    return () => {
      this.gaps = gaps;
      this.rows = rows;
      if (open !== undefined) this.open = rows[open];
      this.parsed = undefined;
    };
  }

  private put(raw: string): string {
    return this.crlf ? `${raw}\r` : raw;
  }

  /** The index in `rows` of a line of the file as it is now. */
  private at(line: number): number {
    if (!this.gaps) return line - 1;
    let left = line;
    return this.rows.findIndex((r) => r.raw !== null && --left === 0);
  }

  /**
   * Moves `count` lines from line `from` to after line `after`, which is not one of them, with new text. The record then
   * has them as removed there and added here, so an undo puts them back.
   */
  move(from: number, count: number, after: number, raws: string[]): void {
    const block = Array.from({ length: count }, (_, i) => this.rows[this.at(from + i)]!);
    const anchor = this.rows[this.at(after)]!;
    for (const r of block) {
      if (r.was === null) this.rows.splice(this.rows.indexOf(r), 1);
      else {
        r.raw = null;
        this.gaps = true;
      }
    }
    this.rows.splice(this.rows.indexOf(anchor) + 1, 0, ...raws.map((raw) => ({ raw: this.put(raw), was: null })));
    this.endings();
    this.parsed = undefined;
  }

  replace(line: number, raw: string): void {
    const row = this.rows[this.at(line)]!;
    row.raw = row.raw?.endsWith("\r") ? `${raw}\r` : raw;
    this.parsed = undefined;
  }

  insertAfter(line: number, raw: string): void {
    this.rows.splice(line === 0 ? 0 : this.at(line) + 1, 0, { raw: this.put(raw), was: null });
    this.endings();
    this.parsed = undefined;
  }

  /**
   * In a CRLF file, `\r` is the end of every line but the last one. After a line was added or taken out at the end, the
   * line that is no longer last gets one, and the line that is last now loses it.
   */
  private endings(): void {
    if (!this.crlf) return;
    const rows = this.rows.filter((r) => r.raw !== null);
    const last = rows.at(-1);
    if (last?.raw?.endsWith("\r") && !this.before!.endsWith("\r")) last.raw = last.raw.slice(0, -1);
    for (const r of rows) if (r !== last && (r.was === null || r === this.open) && !r.raw!.endsWith("\r")) r.raw += "\r";
  }

  /** Marks a line this change depends on, so undoing it is refused once that line has changed. */
  relyOn(line: number): void {
    this.rows[this.at(line)]!.relies = true;
  }

  /** Adds a line at the end of the main content, before a "## History" section if there is one. Returns its line number. */
  append(raw: string): number {
    const rows = this.content.split("\n");
    const { at, end } = appendIndex(rows, bodyStartLine(this.content) - 1);
    this.insertAfter(at, raw);
    // Keep a heading apart from the list, and the file ending in a newline.
    if (at === rows.length || (end < rows.length && at === end)) this.insertAfter(at + 1, "");
    return at + 1;
  }

  /** Sets updated: and adds the client to a plain sources: list, leaving the rest of the frontmatter as written. */
  stamp(today: string, client: string | null): void {
    const end = bodyStartLine(this.content) - 2;
    if (end < 1) return;
    let updated = false;
    for (let i = 1; i < end; i++) {
      const raw = (this.rows[i]!.raw ?? "").replace(/\r$/, "");
      if (/^updated:/.test(raw)) {
        updated = true;
        if (raw !== `updated: ${today}`) this.meta(i, `updated: ${today}`);
      }
      const m = /^sources: \[([A-Za-z0-9 ,._-]*)\]$/.exec(raw);
      if (m && client && /^[A-Za-z0-9._-]+$/.test(client)) {
        const list = m[1]!.split(",").map((s) => s.trim()).filter(Boolean);
        if (!list.includes(client)) this.meta(i, `sources: [${[...list, client].join(", ")}]`);
      }
    }
    if (!updated) this.rows.splice(end, 0, { raw: this.put(`updated: ${today}`), was: null, meta: true });
    this.parsed = undefined;
  }

  private meta(index: number, raw: string): void {
    this.replace(index + 1, raw);
    this.rows[index]!.meta = true;
  }

  /** The changed lines, in file order. */
  changes(): LineChange[] {
    const out: LineChange[] = [];
    let line = 0;
    let prev: string | undefined;
    for (const r of this.rows) {
      if (r.raw === null) {
        if (r.was !== null) out.push({ line: line + 1, old: r.was, new: null, ...(r.meta ? { meta: true as const } : {}), ...(prev !== undefined ? { prev } : {}) });
        continue;
      }
      line++;
      prev = r.raw;
      if (r.raw !== r.was) out.push({ line, old: r.was, new: r.raw, ...(r.meta ? { meta: true as const } : {}) });
      else if (r.relies) out.push({ line, old: r.was, new: r.raw });
    }
    return out;
  }

  /**
   * Takes earlier changes back out. With `exact` the file is byte for byte as the change left it, so every line is where
   * the record says. Otherwise lines are found by their text, frontmatter and blank lines are left as they are now, and
   * any line that a later edit touched is returned instead of being changed.
   */
  revert(changes: LineChange[], exact: boolean): LineChange[] {
    const rows = [...this.rows];
    const missing: LineChange[] = [];
    const found = new Map<LineChange, Row>();
    const claimed = new Set<Row>();
    // The last line of a CRLF file gets a line ending when another follows it. That is no edit of the line.
    const bare = (raw: string | null): string | null => (exact || !this.crlf ? raw : (raw?.replace(/\r$/, "") ?? null));
    const find = (raw: string, near: number): Row | undefined => {
      let best: Row | undefined;
      let distance = Infinity;
      rows.forEach((r, i) => {
        if (bare(r.raw) === bare(raw) && !claimed.has(r) && Math.abs(i - near) < distance) {
          best = r;
          distance = Math.abs(i - near);
        }
      });
      return best;
    };
    const work = exact ? changes : changes.filter((c) => !c.meta && (c.new ?? c.old ?? "").trim() !== "");
    for (const c of work) {
      if (c.new === null) continue;
      const row = find(c.new, c.line - 1);
      if (!row) missing.push(c);
      else {
        claimed.add(row);
        found.set(c, row);
      }
    }
    if (missing.length > 0) return missing;
    const placed = new Map<Row, Row>();
    this.gaps = true; // Taking an added line out leaves its row, for the record.
    for (const c of work) {
      const row = found.get(c);
      if (row) {
        if (c.old === c.new) row.relies = true;
        else if (exact || c.old === null || !this.crlf) row.raw = c.old;
        else row.raw = `${bare(c.old)}${row.raw!.endsWith("\r") ? "\r" : ""}`;
        if (c.meta) row.meta = true;
        continue;
      }
      const back: Row = { raw: c.old, was: null, ...(c.meta ? { meta: true as const } : {}) };
      if (exact) {
        const next = rows[c.line - 1];
        this.rows.splice(next ? this.rows.indexOf(next) : this.rows.length, 0, back);
        continue;
      }
      const anchor = c.prev === undefined ? undefined : find(c.prev, c.line - 2);
      const after = anchor && (placed.get(anchor) ?? anchor);
      if (after && anchor) {
        this.rows.splice(this.rows.indexOf(after) + 1, 0, back);
        placed.set(anchor, back);
      } else {
        this.parsed = undefined;
        const line = this.append(c.old ?? "");
        this.rows[this.at(line)] = back; // As stored, without a second line ending.
      }
    }
    if (!exact) this.endings();
    this.parsed = undefined;
    return [];
  }
}
