// Grok brief: a compact plain-text summary of memory, for pasting into custom instructions.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseMemoryFile } from "../core/format.ts";
import { isLiveAt } from "../core/temporal.ts";
import type { Snapshot, StoredFile } from "../core/types.ts";

export interface BriefOptions {
  maxChars?: number;
  now: Date;
  /** Restrict to these files or path prefixes (e.g. "areas/snoozly.md", "areas/"). Default: everything the brief uses. */
  include?: string[];
  /** Keep facts containing email addresses or phone numbers. Default false: the brief is pasted into a third-party app. */
  includeContact?: boolean;
}

const MAX_FACT_CHARS = 160;
const LESSONS_PATH = "topics/agent-lessons.md";

interface Candidate {
  text: string;
  at: string;
  updated: string;
  order: number;
}

export function cleanFactText(raw: string): string {
  let t = raw
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^\s*(?:[-*]\s+)?(?:\[(?:stated|inferred|observed)\]\s*)?/, "")
    .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2")
    .replace(/\[\[([^\]]*)\]\]/g, "$1")
    .replace(/\s*\u2014\s*/g, ", ")
    .replace(/\u2014/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length > MAX_FACT_CHARS) {
    const cut = t.slice(0, MAX_FACT_CHARS + 1);
    const space = cut.lastIndexOf(" ");
    t = (space > 0 ? cut.slice(0, space) : cut.slice(0, MAX_FACT_CHARS)).replace(/[\s,;:]+$/, "");
  }
  return t;
}

/** Facts current on asOf, outside a History section: superseded and not-yet-started lines are left out. */
function candidates(file: StoredFile | undefined, order: { n: number }, asOf: string): Candidate[] {
  if (!file) return [];
  const parsed = parseMemoryFile(file.content);
  const updated = parsed.frontmatter.updated ?? "";
  const out: Candidate[] = [];
  for (const f of parsed.facts) {
    if (f.section && f.section.trim().toLowerCase() === "history") continue;
    if (!isLiveAt(f, asOf)) continue;
    const text = cleanFactText(`- ${f.text}`);
    if (text === "") continue;
    out.push({ text, at: f.at ?? updated, updated, order: order.n++ });
  }
  return out;
}

const CONTACT = /[\w.+-]+@[\w-]+\.[\w.]+|(?:\+44\s?|\b0)7\d{3}\s?\d{3}\s?\d{3}\b|\+?\d[\d\s()-]{9,}\d/;

/** Share of the character budget per section; unused budget rolls over to the next section. */
const SECTION_SHARES: Array<[string, number]> = [
  ["profile", 0.35],
  ["preferences", 0.35],
  ["areas", 0.2],
  ["lessons", 0.1],
];

export function buildBrief(snapshot: Snapshot, opts: BriefOptions): string {
  const maxChars = opts.maxChars ?? 1500;
  const asOf = opts.now.toISOString().slice(0, 10);
  const header = `About me (from my memory, as of ${asOf}):`;
  const allowed = (path: string): boolean => !opts.include || opts.include.some((p) => path === p || path.startsWith(p));
  const files = new Map(snapshot.files.filter((f) => allowed(f.path)).map((f) => [f.path, f]));
  const order = { n: 0 };
  // Within a file, later lines are usually newer, so ties on date prefer later lines.
  const newestFirst = (a: Candidate, b: Candidate): number =>
    b.at.localeCompare(a.at) || b.updated.localeCompare(a.updated) || b.order - a.order;
  const sections: Record<string, Candidate[]> = {
    profile: candidates(files.get("profile.md"), order, asOf),
    preferences: candidates(files.get("preferences.md"), order, asOf),
    areas: [...files.values()]
      .filter((f) => f.path.startsWith("areas/"))
      .flatMap((f) => candidates(f, order, asOf))
      .sort(newestFirst),
    lessons: candidates(files.get(LESSONS_PATH), order, asOf).sort(newestFirst),
  };

  const lines = [header];
  let length = header.length;
  const seen = new Set<string>();
  let carry = 0;
  for (const [name, share] of SECTION_SHARES) {
    const budget = Math.floor((maxChars - header.length) * share) + carry;
    let used = 0;
    for (const c of sections[name] ?? []) {
      if (!opts.includeContact && CONTACT.test(c.text)) continue;
      const key = c.text.toLowerCase();
      if (seen.has(key)) continue;
      const line = `- ${c.text}`;
      // Skip facts that do not fit rather than stopping, so shorter facts can still use the space.
      if (used + 1 + line.length > budget || length + 1 + line.length > maxChars) continue;
      seen.add(key);
      lines.push(line);
      used += 1 + line.length;
      length += 1 + line.length;
    }
    carry = budget - used;
  }
  return lines.join("\n");
}

/** Read a clone of the memory repo from disk into a Snapshot (markdown files only, no .git, no evals). */
export async function snapshotFromDir(root: string): Promise<Snapshot> {
  const files: StoredFile[] = [];
  async function walk(prefix: string): Promise<void> {
    for (const e of await readdir(join(root, prefix), { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (rel === "evals") continue;
        await walk(rel);
      } else if (e.isFile() && e.name.endsWith(".md")) {
        files.push({ path: rel, content: await readFile(join(root, rel), "utf8"), version: "local" });
      }
    }
  }
  await walk("");
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { head: "local", files };
}
