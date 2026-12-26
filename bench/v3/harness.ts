// Shared by the held-out scorers. Runs the real tool handlers of any source tree of this repository (v2, v3) over an
// in-memory store with a fixed clock, so one script scores every version in the same way.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { RetrievalDeps, ToolContext, ToolOutput } from "../../src/core/types.ts";

/** Today in the invented world (bench/v3/README.md). */
export const AS_OF = "2026-12-20";
export const V3_ROOT = import.meta.dirname;
export const REPO_ROOT = resolve(V3_ROOT, "..", "..");
const MODELS = join(REPO_ROOT, ".cache", "models");

export type Mode = "keywords" | "hybrid";
export interface MemoryFile {
  path: string;
  content: string;
}

/**
 * Where a file of the set is stored when it is loaded. Some project files were written straight under the project
 * (projects/latch/log.md), a place no version of the server accepts: it neither reads nor searches them. They are
 * loaded under topics/ instead (projects/latch/topics/log.md). Text and gold stay as written; see README.md.
 */
export function placedPath(path: string): string {
  const [root, project, file, ...rest] = path.split("/");
  if (root !== "projects" || !project || !file?.endsWith(".md") || rest.length > 0) return path;
  const accepted = ["profile.md", "preferences.md", "index.md", "overview.md", `${project}.md`];
  return accepted.includes(file) ? path : `projects/${project}/topics/${file}`;
}

export const placed = (files: MemoryFile[]): MemoryFile[] => files.map((f) => ({ ...f, path: placedPath(f.path) }));

export interface Tree {
  root: string;
  /** Short commit, with "+changes" when src/ differs from it, or null outside Git. */
  commit: string | null;
  tools: string[];
  /** Descriptions and input schemas as a client sees them, for the named tools or all. */
  describe(names?: string[]): string;
  /** Paths among `files` that this tree's server cannot read or search. */
  unreadable(files: MemoryFile[]): string[];
  /** Refuses files the server cannot read, which would score as misses, unless allowUnreadable is set. */
  open(files: MemoryFile[], day: string, mode?: Mode, allowUnreadable?: boolean): Promise<Session>;
}

export interface Session {
  call(tool: string, input: Record<string, unknown>): Promise<ToolOutput>;
  /** Every file, server records under evals/ included. */
  files(): Promise<MemoryFile[]>;
}

function gitCommit(root: string): string | null {
  try {
    const git = (...args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return git("rev-parse", "--short", "HEAD") + (git("status", "--porcelain", "--", "src") === "" ? "" : "+changes");
  } catch {
    return null;
  }
}

/**
 * Even with the model on disk the library asks Hugging Face whether each file exists, so a rate limit there stops the
 * run. Answers those requests from the pinned copy in `dir`; anything not on disk is still downloaded.
 */
async function useCachedModel(dir: string): Promise<void> {
  const { env } = await import("@huggingface/transformers");
  const download = globalThis.fetch;
  env.fetch = async (url: string | URL, init?: RequestInit) => {
    const file = join(dir, /\/resolve\/[^/]+\/(.+)$/.exec(String(url))?.[1] ?? "missing");
    return existsSync(file) ? new Response(readFileSync(file)) : download(url, init);
  };
}

/** Loads the tool handlers, the in-memory store and the local embedder of the tree at `path`. */
export async function loadTree(path: string): Promise<Tree> {
  const root = resolve(path);
  if (!existsSync(join(root, "src/core/tools.ts"))) throw new Error(`${root} is not a source tree of this repository (no src/core/tools.ts)`);
  const load = <T>(file: string): Promise<T> => import(pathToFileURL(join(root, file)).href) as Promise<T>;
  const { TOOLS } = await load<typeof import("../../src/core/tools.ts")>("src/core/tools.ts");
  const { isMemoryPath } = await load<typeof import("../../src/core/paths.ts")>("src/core/paths.ts");
  const { InMemoryStore } = await load<typeof import("../../src/store/memory.ts")>("src/store/memory.ts");

  /** The tree's own local embedder and index. Nothing is written to the shared embeddings cache. */
  const retrieval = async (files: MemoryFile[], now: Date): Promise<RetrievalDeps> => {
    const local = await load<typeof import("../../src/store/index/local.ts")>("src/store/index/local.ts");
    const { syncIndex } = await load<typeof import("../../src/store/index/sync.ts")>("src/store/index/sync.ts");
    const { buildCorpus } = await load<typeof import("../../src/core/retrieval/index.ts")>("src/core/retrieval/index.ts");
    await useCachedModel(join(MODELS, local.LOCAL_MODEL, local.LOCAL_MODEL_REVISION));
    const store = new InMemoryStore();
    await store.seed(Object.fromEntries(files.map((f) => [f.path, f.content])));
    const embedder = new local.LocalEmbedder({ modelDir: MODELS });
    const index = new local.InMemoryVectorIndex();
    await syncIndex(buildCorpus(await store.snapshot(), now), embedder, index);
    return { embedder, index };
  };

  const unreadable = (files: MemoryFile[]): string[] => files.map((f) => f.path).filter((p) => !p.startsWith("evals/") && !isMemoryPath(p));

  return {
    root,
    commit: gitCommit(root),
    tools: TOOLS.map((t) => t.name),
    describe: (names = []) =>
      TOOLS.filter((t) => names.length === 0 || names.includes(t.name))
        .map((t) => `# ${t.name}\n\n${t.description}\n\nInput: ${JSON.stringify(z.toJSONSchema(t.inputSchema as z.ZodType, { io: "input" }))}\n`)
        .join("\n"),
    unreadable,
    open: async (files, day, mode = "keywords", allowUnreadable = false) => {
      const bad = unreadable(files);
      if (bad.length > 0 && !allowUnreadable) throw new Error(`the server cannot read ${bad.join(", ")}`);
      const now = new Date(`${day}T12:00:00Z`);
      const store = new InMemoryStore();
      await store.seed(Object.fromEntries(files.map((f) => [f.path, f.content])));
      const ctx: ToolContext = {
        store,
        actor: { client: "bench", user: "bench", userId: 1 },
        now: () => new Date(now),
        ...(mode === "hybrid" ? { retrieval: await retrieval(files, now) } : {}),
      };
      return {
        call: async (name, input) => {
          const tool = TOOLS.find((t) => t.name === name);
          if (!tool) throw new Error(`the tree at ${root} has no tool ${name}`);
          return tool.handler(ctx, input);
        },
        files: async () => (await store.snapshot({ includeEvals: true })).files.map(({ path: p, content }) => ({ path: p, content })),
      };
    },
  };
}

/** The repository's estimate everywhere (docs/v3-contracts.md, C): characters / 4, rounded up. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Every Markdown file under `dir`, with paths relative to it. */
export function readWorld(dir: string = join(V3_ROOT, "world")): MemoryFile[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => join(e.parentPath, e.name))
    .sort()
    .map((full) => ({ path: relative(dir, full).split(sep).join("/"), content: readFileSync(full, "utf8") }));
}

/** The invented memory, each file where the server can read it. */
export const loadWorld = (): MemoryFile[] => placed(readWorld());

export interface MemoryLine {
  path: string;
  /** 1-based line in the file. */
  line: number;
  /** The whole line as stored. */
  raw: string;
  /** Without bullet, tag and trailing comment. */
  text: string;
  meta: string;
  /** Has until: or superseded_by:, whatever the date. */
  closed: boolean;
}

/** The body lines of memory files. Parsed here on purpose: a scorer must not lean on the code it measures. */
export function memoryLines(files: MemoryFile[]): MemoryLine[] {
  const out: MemoryLine[] = [];
  for (const { path, content } of files) {
    if (path.startsWith("evals/")) continue;
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const start = lines[0] === "---" ? lines.indexOf("---", 1) + 1 : 0;
    lines.forEach((raw, i) => {
      if (i < start || raw.trim() === "" || /^\s{0,3}#{1,6}\s/.test(raw)) return;
      const comment = /\s*<!--(.*)-->\s*$/.exec(raw);
      const meta = comment?.[1]?.trim() ?? "";
      const text = (comment ? raw.slice(0, comment.index) : raw).trim().replace(/^[-*+]\s+/, "").replace(/^\[(?:stated|inferred|observed)\]\s*/i, "").trim();
      out.push({ path, line: i + 1, raw, text, meta, closed: /(?:^|\s)(?:until|superseded_by):/.test(meta) });
    });
  }
  return out;
}

/** "12/20 (60%)", or "none" when there is nothing to count. */
export function share(n: number, of: number): string {
  return of === 0 ? "none" : `${n}/${of} (${Math.round((100 * n) / of)}%)`;
}
