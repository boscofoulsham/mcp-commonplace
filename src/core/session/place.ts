// Which file a new fact goes in when the calling agent gave no path. The server picks one only when the fact names
// exactly one existing file, by its name or an alias. It never works out what a sentence is about.
import type { FileHead } from "./view.ts";

interface Name {
  path: string;
  /** Lowercase, for searching. */
  text: string;
  written: string;
  /** The folder of a project, not a name somebody gave the file. */
  folder?: true;
}

/** Names that stand for the user's own files whatever they hold, so finding the word in a fact says nothing. */
const NOT_NAMES = new Set(["profile", "user", "the user", "me", "i"]);
/** "The user" can be the person whose memory this is or a product's user, so it never settles the file. */
const THE_USER = /^user\b|\bthe user\b/i;
export const USER_FILES = ["profile.md", "preferences.md"];

const spaced = (s: string): string => s.replace(/[\u2018\u2019]/g, "'").replace(/[-_\s]+/g, " ").trim();
/** Lowercase, one character for one. */
const lower = (s: string): string => s.replace(/\p{Lu}/gu, (c) => (c.toLowerCase().length === c.length ? c.toLowerCase() : c));

export class FileNames {
  private readonly names: Name[];

  constructor(heads: Iterable<FileHead>) {
    const all = [...heads].filter((h) => h.path !== "preferences.md");
    const own = all.flatMap((h) => [h.name, ...h.aliases].map((n) => ({ path: h.path, written: spaced(n), text: lower(spaced(n)) })));
    const taken = new Set(own.map((n) => `${/^projects\/[^/]+\//.exec(n.path)?.[0]}${n.text}`));
    // As in search, a project's folder name is a name of its files, "alpha" of projects/alpha/overview.md. All of them,
    // so it settles the file only if there is one, and none if one of them has that name itself.
    const folders = all.flatMap((h): Name[] => {
      const folder = /^projects\/([^/]+)\//.exec(h.path)?.[1];
      const text = folder && spaced(folder);
      if (!text || taken.has(`projects/${folder}/${text}`)) return [];
      return [{ path: h.path, written: text, text, folder: true }];
    });
    this.names = [...own, ...folders]
      .filter((n) => n.text !== "" && !NOT_NAMES.has(n.text))
      .sort((a, b) => b.text.length - a.text.length);
  }

  /**
   * The files a text names. The longest name wins where two overlap. A one-word name counts only when it is written
   * with a capital or just as in the file, because "launch" is mostly a word and not the file "Launch". A person's
   * one-word name next to another capitalised word is `unsure`: "Sam Patel" need not be the Sam of people/sam-example.md.
   * So is a project's one-word folder name at the start of a sentence.
   */
  in(fact: string): { sure: string[]; unsure: string[] } {
    const text = spaced(fact);
    const low = lower(text);
    const taken: Array<[number, number, string]> = [];
    const sure = new Set<string>();
    const unsure = new Set<string>();
    for (const n of this.names) {
      for (let at = low.indexOf(n.text); at >= 0; at = low.indexOf(n.text, at + 1)) {
        const end = at + n.text.length;
        if (/[\p{L}\p{N}]$/u.test(text.slice(0, at)) || /^[\p{L}\p{N}+#]/u.test(text.slice(end))) continue;
        if (taken.some(([s, e, name]) => at < e && end > s && name !== n.text)) continue;
        const written = text.slice(at, end);
        const oneWord = !n.text.includes(" ");
        if (oneWord && /^\p{Ll}/u.test(written) && !(written === n.written && /\p{Lu}/u.test(written))) continue;
        taken.push([at, end, n.text]);
        const person = n.path === "profile.md" || /(?:^|\/)people\//.test(n.path);
        const fullName = oneWord && person && (/^ \p{Lu}/u.test(text.slice(end)) || /\P{L}\p{Lu}\p{L}* $/u.test(text.slice(0, at)));
        // "Research suggests ..." has its capital because it starts the sentence, so it need not be projects/research/.
        const starts = oneWord && n.folder && /(?:^|[.!?:]\s)["'(]?$/.test(text.slice(0, at));
        (fullName || starts ? unsure : sure).add(n.path);
      }
    }
    return { sure: [...sure], unsure: [...unsure].filter((p) => !sure.has(p)) };
  }
}

export type Placement = { path: string } | { path: null; why: string; options: string[] };

export function placeFact(text: string, names: FileNames): Placement {
  const { sure, unsure } = names.in(text);
  const named = [...sure, ...unsure];
  if (THE_USER.test(text.trim())) return { path: null, why: '"the user" can be the person or a product\'s user', options: [...USER_FILES, ...named] };
  if (sure.length === 1 && unsure.length === 0) return { path: sure[0]! };
  if (named.length > 1) return { path: null, why: "it names more than one file", options: named };
  if (named.length === 1) return { path: null, why: `the name in it may not be the one ${named[0]} is about`, options: named };
  return { path: null, why: "it names no file by its name or an alias", options: [] };
}
