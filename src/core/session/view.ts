// The memory as one save sees it: every current and closed fact line, the names files go by, and the edits made so
// far, so a later fact in the same call is compared with the earlier ones too.
import { bodyStartLine, placeOf, type Place } from "../format.ts";
import { isMemoryPath } from "../paths.ts";
import { isDotted } from "../retrieval/updates.ts";
import { isLiveAt } from "../temporal.ts";
import type { FactLine, StoredFile } from "../types.ts";
import { appendIndex, bulletAt, Draft, factsOf, headOf, plainText, type Bullet } from "./lines.ts";
import { FileNames } from "./place.ts";
import { SimilarLines } from "./similar.ts";

export interface StoredLine extends Bullet {
  path: string;
  /** The bullet's first line, as the parser reads it. */
  fact: FactLine;
  /** Current today, with no end date set. */
  open: boolean;
  /** Under a "## History" heading, or no longer true. */
  closed: boolean;
  /** One of the facts of this same call, written by it or stored before. */
  fresh?: true;
  /** Not true yet: the date it starts. */
  starts?: string;
}

export interface FileHead {
  path: string;
  name: string;
  aliases: string[];
}

const RANK: Record<string, number> = { stated: 3, observed: 2, inferred: 1 };
export const rank = (tag: string | null | undefined): number => RANK[tag ?? ""] ?? 0;

export class MemoryView {
  readonly today: string;
  readonly heads: FileHead[] = [];
  private readonly contents = new Map<string, string>();
  private readonly drafts = new Map<string, Draft>();
  private readonly lines = new Map<string, StoredLine[]>();
  private fileNames: FileNames | undefined;
  private readonly plain = new WeakMap<FactLine, string[]>();
  private readonly freshIds = new Set<string>();

  constructor(files: StoredFile[], today: string) {
    this.today = today;
    for (const f of files) {
      if (!isMemoryPath(f.path)) continue;
      this.contents.set(f.path, f.content);
      this.heads.push({ path: f.path, ...headOf(f.content) });
      this.load(f.path, f.content, factsOf(f.content));
    }
  }

  private load(path: string, content: string, facts: FactLine[]): void {
    const rows = content.replace(/\r\n/g, "\n").split("\n");
    const lines = facts.map((fact): StoredLine => {
      const history = fact.section?.trim().toLowerCase() === "history";
      const live = isLiveAt(fact, this.today) && !history;
      const start = fact.from ?? fact.at;
      return {
        path,
        fact,
        ...bulletAt(rows, fact),
        open: live && !fact.until && !fact.supersededBy,
        closed: !live,
        ...(start && start > this.today && !history && !fact.supersededBy ? { starts: start } : {}),
        ...(this.freshIds.has(`${path}#${fact.id}`) ? { fresh: true as const } : {}),
      };
    });
    this.lines.set(path, lines);
  }

  /** A file this change created: its name counts from now on, as it will for the next call. */
  addFile(path: string): void {
    this.heads.push({ path, ...headOf(this.content(path) ?? "") });
    this.fileNames = undefined;
  }

  get names(): FileNames {
    return (this.fileNames ??= new FileNames(this.heads));
  }

  /** The line's sentence for comparing whole texts. */
  plainOf(line: StoredLine): string {
    return this.wordings(line)[0]!;
  }

  /** The line says this text (see plainText). Text without an indent below it may or may not be the end of the sentence, so both count. */
  says(line: StoredLine, plain: string): boolean {
    return this.wordings(line).includes(plain);
  }

  private wordings(line: StoredLine): string[] {
    let p = this.plain.get(line.fact);
    if (p === undefined) {
      p = [plainText(line.sentence), ...(line.below ? [plainText(`${line.sentence} ${line.below}`)] : [])];
      this.plain.set(line.fact, p);
    }
    return p;
  }

  /** Where the line stands now. Compared by id, and only within one file. */
  placeOf(line: StoredLine): Place {
    const rows = this.rows(line.path);
    return placeOf(rows, line.fact.line - 1, this.first(line.path));
  }

  /** Where a new line would go. */
  newPlace(path: string): Place {
    const [rows, first] = [this.rows(path), this.first(path)];
    return placeOf(rows, appendIndex(rows, first).at, first, 0);
  }

  private rows(path: string): string[] {
    return (this.content(path) ?? "").replace(/\r\n/g, "\n").split("\n");
  }

  private first(path: string): number {
    return bodyStartLine(this.content(path) ?? "") - 1;
  }

  linesIn(path: string): StoredLine[] {
    return this.lines.get(path) ?? [];
  }

  *all(): Iterable<StoredLine> {
    for (const list of this.lines.values()) yield* list;
  }

  /** An index of the lines that are current and can be replaced, as they are now, without the facts of this call. */
  similar(): SimilarLines {
    return new SimilarLines([...this.all()].filter((l) => l.open && !l.fresh));
  }

  /**
   * The lines that hold the same attribute as a fact with this key in this file. A plain key such as "birthday" means
   * something else in every file, so it counts only there; a dotted one names its subject. Search has the same rule.
   */
  withKey(key: string, path: string | null): StoredLine[] {
    return [...(isDotted(key) ? this.all() : this.linesIn(path ?? ""))].filter((l) => l.fact.key === key && !l.closed);
  }

  withId(id: string): StoredLine[] {
    return [...this.all()].filter((l) => l.fact.id === id);
  }

  has(path: string): boolean {
    return this.contents.has(path) || this.drafts.has(path);
  }

  /** The file as a draft to edit; call `reload` after changing it. */
  draft(path: string, create?: string): Draft {
    let d = this.drafts.get(path);
    if (!d) {
      const before = this.contents.get(path);
      d = new Draft(path, before ?? null, before === undefined ? (create ?? "") : "");
      this.drafts.set(path, d);
    }
    return d;
  }

  markFresh(path: string, id: string): void {
    this.freshIds.add(`${path}#${id}`);
  }

  /** The line is one of the facts of this call, so another fact of the same call must not close it unasked. */
  protect(line: StoredLine): void {
    this.markFresh(line.path, line.fact.id);
    line.fresh = true;
  }

  reload(path: string): void {
    const d = this.drafts.get(path);
    if (d) this.load(path, d.content, d.facts());
  }

  content(path: string): string | undefined {
    return this.drafts.get(path)?.content ?? this.contents.get(path);
  }

  /** Drafts that belong in the change's record: edited, or relied on by an edit elsewhere. */
  recorded(): Draft[] {
    return [...this.drafts.values()].filter((d) => d.changed || (d.before !== null && d.changes().length > 0)).sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  changed(): Draft[] {
    return [...this.drafts.values()].filter((d) => d.changed).sort((a, b) => (a.path < b.path ? -1 : 1));
  }
}
