// The memory as one save sees it: every current and closed fact line, the names files go by, and the edits made so
// far, so a later fact in the same call is compared with the earlier ones too.
//
// Reading a whole memory carefully would not fit a free Worker's CPU budget, so it is done in two steps: every line is
// split into word stems (cheap), and only the few dozen lines that share words with a new fact are read in full.
import { isMemoryPath, slugOf } from "../paths.ts";
import { isLiveAt } from "../temporal.ts";
import type { FactLine, StoredFile } from "../types.ts";
import { Draft, factsOf, headOf } from "./lines.ts";
import { plainText, readStatement, roughKeys, USER, type Entity, type EntityIndex, type Statement } from "./statement.ts";

export interface StoredLine {
  path: string;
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
  description: string;
  aliases: string[];
}

const RANK: Record<string, number> = { stated: 3, observed: 2, inferred: 1 };
export const rank = (tag: string | null | undefined): number => RANK[tag ?? ""] ?? 0;

const COMPANY = /^(?:ltd|limited|inc|plc|llc|gmbh|co)$/;
const ROLE_ALIAS = /^(?:the )?(?:c[a-z]o|vp|owner|founder|co-?founder|boss|manager|director|me|chair|head|lead|(?:head|director|vp) of .*|.* (?:lead|manager|director))$/i;

/** Lines read in full per fact. */
const MAX_CANDIDATES = 40;

export class MemoryView {
  readonly today: string;
  readonly heads: FileHead[] = [];
  readonly entities: EntityIndex = new Map();
  private readonly contents = new Map<string, string>();
  private readonly drafts = new Map<string, Draft>();
  private readonly lines = new Map<string, StoredLine[]>();
  /** Word stem to the lines that have it; built when first needed, which the tidy never does. */
  private postings: Map<string, Set<StoredLine>> | undefined;
  private readonly stems = new Map<string, string[]>();
  private statements = new WeakMap<FactLine, Statement>();
  private readonly plain = new WeakMap<FactLine, string>();
  private readonly freshIds = new Set<string>();

  constructor(files: StoredFile[], today: string) {
    this.today = today;
    for (const f of files) {
      if (!isMemoryPath(f.path)) continue;
      this.contents.set(f.path, f.content);
      this.heads.push({ path: f.path, ...headOf(f.content) });
      this.load(f.path, factsOf(f.content));
    }
    this.addEntities();
  }

  private load(path: string, facts: FactLine[]): void {
    if (this.postings) for (const old of this.lines.get(path) ?? []) for (const k of this.keysOf(old.fact.text)) this.postings.get(k)?.delete(old);
    const lines = facts.map((fact): StoredLine => {
      const history = fact.section?.trim().toLowerCase() === "history";
      const live = isLiveAt(fact, this.today) && !history;
      const start = fact.from ?? fact.at;
      return {
        path,
        fact,
        open: live && !fact.until && !fact.supersededBy,
        closed: !live,
        ...(start && start > this.today && !history && !fact.supersededBy ? { starts: start } : {}),
        ...(this.freshIds.has(`${path}#${fact.id}`) ? { fresh: true as const } : {}),
      };
    });
    this.lines.set(path, lines);
    if (this.postings) this.index(this.postings, lines);
  }

  private index(postings: Map<string, Set<StoredLine>>, lines: Iterable<StoredLine>): void {
    for (const l of lines) {
      for (const k of this.keysOf(l.fact.text)) {
        const set = postings.get(k);
        if (set) set.add(l);
        else postings.set(k, new Set([l]));
      }
    }
  }

  private keysOf(text: string): string[] {
    let keys = this.stems.get(text);
    if (!keys) this.stems.set(text, (keys = roughKeys(text)));
    return keys;
  }

  /** A file this change created: its name counts from now on, as it will for the next call. */
  addFile(path: string): void {
    this.heads.push({ path, ...headOf(this.content(path) ?? "") });
    // Snapshot order, so that this call and the next one read names the same way.
    this.heads.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    this.entities.clear();
    this.addEntities();
    this.statements = new WeakMap();
  }

  private addEntities(): void {
    const add = (e: Entity): void => {
      const first = e.words[0];
      if (!first) return;
      const list = this.entities.get(first) ?? [];
      if (!list.some((x) => x.id === e.id && x.words.join(" ") === e.words.join(" "))) list.push(e);
      this.entities.set(first, list);
    };
    const wordsOf = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const firstNames = new Map<string, Set<string>>();
    for (const h of this.heads) {
      const id = h.path === "profile.md" || h.path === "preferences.md" ? USER : `@${entityOf(h.path)}`;
      const person = h.path === "profile.md" || /(?:^|\/)people\//.test(h.path);
      if (h.path === "preferences.md" || /\/preferences\.md$/.test(h.path)) continue;
      const ownWords = wordsOf(`${h.name} ${slugOf(h.path)}`).filter((w) => !COMPANY.test(w));
      const own = wordsOf(h.name).filter((w) => !COMPANY.test(w)).join(" ");
      const initials = own.includes(" ") ? own.split(" ").map((w) => w[0]).join("") : "\u0000";
      for (const phrase of [h.name, ...h.aliases]) {
        const words = wordsOf(phrase);
        // "CTO" and "Head of Growth" are jobs: the person who has one can change, so they do not name the person.
        if (words.length === 0 || ROLE_ALIAS.test(phrase.trim()) || words.length > 6 || (h.path === "profile.md" && /^(?:profile|user|the user)$/i.test(phrase.trim()))) continue;
        if (person) add({ id, words });
        else {
          // A topic's aliases need not mean one thing: a file on competitors is "called" each of them.
          const as = words.filter((w) => !COMPANY.test(w)).join(" ");
          const related = as === initials || ownWords.some((w) => words.includes(w));
          add({ id, words, as: as === initials ? own : as, ...(related ? {} : { token: `${id}:${as}` }) });
        }
        if (person && words.length > 1) firstNames.set(words[0]!, (firstNames.get(words[0]!) ?? new Set()).add(id));
      }
    }
    for (const [name, ids] of firstNames) {
      const taken = (this.entities.get(name) ?? []).some((e) => e.words.length === 1);
      if (ids.size === 1 && !taken) add({ id: [...ids][0]!, words: [name], loose: true });
    }
  }

  read(text: string): Statement {
    return readStatement(text, this.entities);
  }

  statement(fact: FactLine): Statement {
    let s = this.statements.get(fact);
    if (!s) {
      s = this.read(fact.text);
      this.statements.set(fact, s);
    }
    return s;
  }

  /** The line's text for comparing whole texts. */
  plainOf(fact: FactLine): string {
    let p = this.plain.get(fact);
    if (p === undefined) this.plain.set(fact, (p = plainText(fact.text)));
    return p;
  }

  linesIn(path: string): StoredLine[] {
    return this.lines.get(path) ?? [];
  }

  *all(): Iterable<StoredLine> {
    for (const list of this.lines.values()) yield* list;
  }

  /** Lines that share words with the text, the most alike first. A word most lines have counts for little. */
  near(text: string, names: Iterable<string> = []): StoredLine[] {
    const keys = new Set(roughKeys(text));
    // A file's other names too: "EF" finds the lines that say "Entrepreneur First".
    for (const id of names) for (const list of this.entities.values()) for (const e of list) if (e.id === id) for (const w of e.words) keys.add(roughKeys(w)[0] ?? w);
    if (!this.postings) this.index((this.postings = new Map()), this.all());
    const score = new Map<StoredLine, number>();
    for (const k of keys) {
      const list = this.postings.get(k);
      if (!list) continue;
      const weight = 1 / Math.log2(2 + list.size);
      for (const l of list) score.set(l, (score.get(l) ?? 0) + weight);
    }
    return [...score].sort((a, b) => b[1] - a[1]).slice(0, MAX_CANDIDATES).map(([l]) => l);
  }

  withKey(key: string): StoredLine[] {
    return [...this.all()].filter((l) => l.fact.key === key && !l.closed);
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
    if (d) this.load(path, d.facts());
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

/** What a file is about: "areas/snoozly" for areas/snoozly.md, and the project itself for its profile, overview and index. */
export function entityOf(path: string): string {
  const m = /^(projects\/([^/]+))\/([^/]+)\.md$/.exec(path);
  if (m && (["profile", "overview", "index"].includes(m[3]!) || m[3] === m[2])) return m[1]!;
  return path.replace(/\.md$/, "");
}
