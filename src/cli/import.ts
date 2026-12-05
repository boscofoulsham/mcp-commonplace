// Importer: reads a Claude memory export folder and writes normalised memory files into a clone of the private repo.
// Plain fs writes only; the user reviews the diff and commits.
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { normalisePath } from "../core/paths.ts";
import { scanPrivacy } from "../core/privacy.ts";
import { parseMemoryFile, serialiseMemoryFile } from "../core/format.ts";
import { LIMITS, type Frontmatter, type PrivacyCategory, type Provenance } from "../core/types.ts";

export interface ImportOptions {
  from: string;
  to: string;
  client?: string;
  now?: Date;
  dryRun?: boolean;
}

export interface PrivacySkip {
  path: string;
  findings: { category: PrivacyCategory; line: number }[];
}

export interface ImportReport {
  dryRun: boolean;
  client: string;
  date: string;
  filesMapped: number;
  created: number;
  merged: number;
  /** Merged files whose content did not change (everything already present). */
  unchanged: number;
  skippedPrivacy: number;
  factsAdded: number;
  duplicatesSkipped: number;
  untaggedTagged: number;
  overLongLines: number;
  /** Target path for every mapped file. */
  mappings: { from: string; to: string; action: "created" | "merged" | "unchanged" | "skipped-privacy" }[];
  privacySkips: PrivacySkip[];
  /** Untagged list items that were tagged [stated]. */
  untagged: { path: string; line: number; text: string }[];
  longLines: { path: string; line: number; chars: number }[];
  /** Source files that could not be mapped or read, with the reason. */
  unmapped: { from: string; reason: string }[];
}

const META_RE = /\s*<!--\s*by:(\S+)\s+at:(\d{4}-\d{2}-\d{2})\s*-->\s*$/;
const TAG_RE = /^\[(stated|inferred|observed)\]\s*/;
const PROJECT_ROOT_FILES = new Set(["index.md", "overview.md", "profile.md", "preferences.md"]);
const SUBDIRS = new Set(["areas", "people", "topics"]);
const TOP_FILES = new Set(["profile.md", "preferences.md"]);

interface InFact {
  section: string | null;
  tag: Provenance;
  text: string;
  by?: string;
  at?: string;
  untagged: boolean;
  srcLine: number;
}

interface InFile {
  fm: { name?: string; description?: string; sources: string[]; aliases: string[] };
  /** Ordered body items: either a verbatim line or a fact. */
  items: ({ kind: "line"; text: string } | { kind: "fact"; fact: InFact })[];
}

export function mapExportPath(rel: string): string | null {
  const parts = rel.split("/");
  const file = parts[parts.length - 1] ?? "";
  if (parts.length === 1) {
    if (file === "README.md") return null;
    return TOP_FILES.has(file) ? file : `topics/${file}`;
  }
  const first = parts[0] ?? "";
  if (first.startsWith("project-")) {
    const slug = first.slice("project-".length);
    const rest = parts.slice(1);
    if (rest.length === 1) {
      return PROJECT_ROOT_FILES.has(file) ? `projects/${slug}/${file}` : `projects/${slug}/topics/${file}`;
    }
    return `projects/${slug}/${rest.join("/")}`;
  }
  return SUBDIRS.has(first) ? rel : `topics/${file}`;
}

function unquote(v: string): string {
  const t = v.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseFlowList(v: string): string[] {
  const t = v.trim();
  const inner = t.startsWith("[") && t.endsWith("]") ? t.slice(1, -1) : t;
  return inner
    .split(",")
    .map((s) => unquote(s))
    .filter((s) => s.length > 0);
}

function parseExport(text: string): InFile {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const fm: InFile["fm"] = { sources: [], aliases: [] };
  let i = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((l, idx) => idx > 0 && l.trim() === "---");
    if (end > 0) {
      for (const l of lines.slice(1, end)) {
        const m = /^([A-Za-z_]+):\s*(.*)$/.exec(l);
        if (!m) continue;
        const key = m[1] ?? "";
        const val = m[2] ?? "";
        if (key === "name") fm.name = unquote(val);
        else if (key === "description") fm.description = unquote(val);
        else if (key === "sources") fm.sources = parseFlowList(val);
        else if (key === "aliases") fm.aliases = parseFlowList(val);
      }
      i = end + 1;
    }
  }
  const items: InFile["items"] = [];
  let section: string | null = null;
  for (; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const heading = /^##\s+(.*?)\s*$/.exec(raw);
    if (heading) {
      section = heading[1] ?? "";
      items.push({ kind: "line", text: raw });
      continue;
    }
    let body = raw.trim();
    const bullet = /^[-*]\s+/.exec(body);
    const isItem = bullet !== null;
    if (bullet) body = body.slice(bullet[0].length);
    const tagMatch = TAG_RE.exec(body);
    if (!tagMatch && !isItem) {
      items.push({ kind: "line", text: raw });
      continue;
    }
    let tag: Provenance = "stated";
    if (tagMatch) {
      tag = tagMatch[1] as Provenance;
      body = body.slice(tagMatch[0].length);
    }
    let by: string | undefined;
    let at: string | undefined;
    const meta = META_RE.exec(body);
    if (meta) {
      by = meta[1];
      at = meta[2];
      body = body.slice(0, meta.index);
    }
    body = body.trim();
    if (body.length === 0) continue;
    // An untagged bullet holding only [[links]] is a cross-reference, not a fact: keep it as plain text.
    if (!tagMatch && /^(?:\[\[[^\]]+\]\][\s,;]*)+$/.test(body)) {
      items.push({ kind: "line", text: `Related: ${body}` });
      continue;
    }
    items.push({ kind: "fact", fact: { section, tag, text: body, by, at, untagged: !tagMatch, srcLine: i + 1 } });
  }
  return { fm, items };
}

export function factKey(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function renderFact(f: InFact, client: string, date: string): string {
  return `- [${f.tag}] ${f.text} <!-- by:${f.by ?? client} at:${f.at ?? date} -->`;
}

function union(a: string[], b: string[]): string[] {
  const out = [...a];
  for (const x of b) if (!out.some((y) => y.toLowerCase() === x.toLowerCase())) out.push(x);
  return out;
}

async function walk(dir: string, prefix = ""): Promise<string[]> {
  const entries = (await readdir(join(dir, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  const out: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walk(dir, rel)));
    else if (e.isFile() && e.name.endsWith(".md")) out.push(rel);
  }
  return out;
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Insert new fact lines into an existing body, inside the matching section (or at the end of the preamble). */
function insertFacts(body: string, groups: Map<string | null, string[]>): string {
  let lines = body.replace(/\n+$/, "").split("\n");
  if (body.trim() === "") lines = [];
  for (const [section, facts] of groups) {
    if (facts.length === 0) continue;
    if (section === null) {
      const firstHeading = lines.findIndex((l) => /^##\s/.test(l));
      if (firstHeading === -1) lines.push(...facts);
      else {
        let at = firstHeading;
        while (at > 0 && (lines[at - 1] ?? "").trim() === "") at--;
        lines.splice(at, 0, ...facts);
      }
      continue;
    }
    const start = lines.findIndex((l) => {
      const m = /^##\s+(.*?)\s*$/.exec(l);
      return m !== null && m[1] === section;
    });
    if (start === -1) {
      if (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() !== "") lines.push("");
      lines.push(`## ${section}`, ...facts);
      continue;
    }
    let end = lines.findIndex((l, idx) => idx > start && /^##\s/.test(l));
    if (end === -1) end = lines.length;
    while (end > start + 1 && (lines[end - 1] ?? "").trim() === "") end--;
    lines.splice(end, 0, ...facts);
  }
  return lines.join("\n") + "\n";
}

export async function importExport(opts: ImportOptions): Promise<ImportReport> {
  const client = opts.client ?? "import";
  const date = (opts.now ?? new Date()).toISOString().slice(0, 10);
  const dryRun = opts.dryRun ?? false;
  const report: ImportReport = {
    dryRun,
    client,
    date,
    filesMapped: 0,
    created: 0,
    merged: 0,
    unchanged: 0,
    skippedPrivacy: 0,
    factsAdded: 0,
    duplicatesSkipped: 0,
    untaggedTagged: 0,
    overLongLines: 0,
    mappings: [],
    privacySkips: [],
    untagged: [],
    longLines: [],
    unmapped: [],
  };
  const st = await stat(opts.from).catch(() => null);
  if (!st?.isDirectory()) throw new Error(`Export folder not found: ${opts.from}`);

  for (const rel of await walk(opts.from)) {
    const mapped = mapExportPath(rel);
    if (mapped === null) continue;
    let target: string;
    try {
      target = normalisePath(mapped);
    } catch (e) {
      report.unmapped.push({ from: rel, reason: e instanceof Error ? e.message : String(e) });
      continue;
    }
    report.filesMapped++;
    const incoming = parseExport(await readFile(join(opts.from, rel), "utf8"));
    const targetFile = join(opts.to, target);
    const existingText = await readIfExists(targetFile);
    const existing = existingText === null ? null : parseMemoryFile(existingText);

    const seen = new Set<string>((existing?.facts ?? []).map((f) => factKey(f.text)));
    let duplicates = 0;
    const untagged: ImportReport["untagged"] = [];
    const longLines: ImportReport["longLines"] = [];
    const added: { section: string | null; line: string }[] = [];
    const bodyLines: string[] = [];
    for (const item of incoming.items) {
      if (item.kind === "line") {
        bodyLines.push(item.text);
        continue;
      }
      const f = item.fact;
      const key = factKey(f.text);
      if (seen.has(key)) {
        duplicates++;
        continue;
      }
      const line = renderFact(f, client, date);
      if (line.length > LIMITS.maxLineChars) {
        longLines.push({ path: target, line: f.srcLine, chars: line.length });
        continue;
      }
      seen.add(key);
      if (f.untagged) untagged.push({ path: target, line: f.srcLine, text: f.text });
      added.push({ section: f.section, line });
      bodyLines.push(line);
    }

    let content: string;
    if (existing === null) {
      const fm: Frontmatter = {
        name: incoming.fm.name || (target.split("/").pop() ?? target).replace(/\.md$/, ""),
        description: incoming.fm.description ?? "",
        aliases: incoming.fm.aliases,
        sources: union(incoming.fm.sources, [client]),
        updated: date,
        extra: {},
      };
      const body = bodyLines.join("\n").replace(/^\n+/, "").replace(/\n+$/, "");
      content = serialiseMemoryFile(fm, body === "" ? "" : body + "\n");
    } else {
      const groups = new Map<string | null, string[]>();
      for (const a of added) groups.set(a.section, [...(groups.get(a.section) ?? []), a.line]);
      const fm: Frontmatter = {
        ...existing.frontmatter,
        name: existing.frontmatter.name || incoming.fm.name || "",
        description: existing.frontmatter.description || incoming.fm.description || "",
        aliases: union(existing.frontmatter.aliases, incoming.fm.aliases),
        sources: union(existing.frontmatter.sources, [...incoming.fm.sources, client]),
        updated: added.length > 0 ? date : existing.frontmatter.updated,
      };
      content = serialiseMemoryFile(fm, added.length > 0 ? insertFacts(existing.body, groups) : existing.body);
    }

    const findings = scanPrivacy(content, { path: target });
    if (findings.length > 0) {
      report.skippedPrivacy++;
      report.privacySkips.push({ path: target, findings: findings.map((f) => ({ category: f.category, line: f.line })) });
      report.mappings.push({ from: rel, to: target, action: "skipped-privacy" });
      continue;
    }
    report.factsAdded += added.length;
    report.duplicatesSkipped += duplicates;
    report.untaggedTagged += untagged.length;
    report.untagged.push(...untagged);
    report.overLongLines += longLines.length;
    report.longLines.push(...longLines);

    if (existing === null) {
      report.created++;
      report.mappings.push({ from: rel, to: target, action: "created" });
    } else if (content === existingText) {
      report.merged++;
      report.unchanged++;
      report.mappings.push({ from: rel, to: target, action: "unchanged" });
      continue;
    } else {
      report.merged++;
      report.mappings.push({ from: rel, to: target, action: "merged" });
    }
    if (!dryRun) {
      await mkdir(dirname(targetFile), { recursive: true });
      await writeFile(targetFile, content, "utf8");
    }
  }
  return report;
}

export function renderImportReport(r: ImportReport): string {
  const out: string[] = [];
  out.push(`# Import report${r.dryRun ? " (dry run, nothing written)" : ""}`, "");
  out.push(`Client label: ${r.client}`, `Date: ${r.date}`, "");
  out.push("## Counts", "");
  out.push(`- Files mapped: ${r.filesMapped}`);
  out.push(`- Created: ${r.created}`);
  out.push(`- Merged: ${r.merged} (${r.unchanged} unchanged)`);
  out.push(`- Skipped (privacy): ${r.skippedPrivacy}`);
  out.push(`- Facts added: ${r.factsAdded}`);
  out.push(`- Duplicates skipped: ${r.duplicatesSkipped}`);
  out.push(`- Untagged lines tagged [stated]: ${r.untaggedTagged}`);
  out.push(`- Over-long lines (above ${LIMITS.maxLineChars} characters, not imported): ${r.overLongLines}`, "");
  out.push("## Files", "");
  for (const m of r.mappings) out.push(`- ${m.action}: ${m.from} -> ${m.to}`);
  if (r.mappings.length === 0) out.push("- none");
  if (r.privacySkips.length > 0) {
    out.push("", "## Skipped for privacy (not written)", "");
    for (const s of r.privacySkips) {
      out.push(`- ${s.path}: ${s.findings.map((f) => `${f.category} at line ${f.line}`).join(", ")}`);
    }
  }
  if (r.untagged.length > 0) {
    out.push("", "## Untagged lines tagged [stated]", "");
    for (const u of r.untagged) out.push(`- ${u.path} (source line ${u.line}): ${u.text.length > 80 ? u.text.slice(0, 77) + "..." : u.text}`);
  }
  if (r.longLines.length > 0) {
    out.push("", "## Over-long lines", "");
    for (const l of r.longLines) out.push(`- ${l.path} (source line ${l.line}): ${l.chars} characters`);
  }
  if (r.unmapped.length > 0) {
    out.push("", "## Could not be mapped", "");
    for (const u of r.unmapped) out.push(`- ${u.from}: ${u.reason}`);
  }
  out.push("", dryRun(r) ? "Re-run without --dry-run to write the files." : "Review the diff, then commit and push.", "");
  return out.join("\n");
}

function dryRun(r: ImportReport): boolean {
  return r.dryRun;
}

