// `mcp-commonplace ingest`: read one note (meeting note, transcript, release note, decision note),
// work out what memory should learn from it and print the reviewable change set. With --apply the
// edits (appends and supersedes only) go on a NEW branch cut from the tip of the base branch, with
// the same guards as `consolidate`; --open-pr also pushes it and opens a pull request through gh.
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { applyEdits, ingestNote, renderIngestReport, type ChangeSet } from "../core/ingest/index.ts";
import { isoDay } from "../core/temporal.ts";
import type { RetrievalDeps, Snapshot } from "../core/types.ts";
import { snapshotFromDir } from "./brief.ts";
import { commitOnBranch, defaultExec, git, preflight, pushAndOpenPr, UsageError, type ExecFn } from "./git-branch.ts";

/** A note is read whole into memory and parsed; a megabyte is far more than any meeting note. */
export const MAX_NOTE_BYTES = 1024 * 1024;

export interface IngestIo {
  out: (text: string) => void;
  err: (text: string) => void;
  now: () => Date;
  env: Record<string, string | undefined>;
  /** Runs git and gh. Default: node:child_process. Tests inject a fake gh. */
  exec?: ExecFn;
  /** Builds the dense retrieval deps for --dense. Default: the local embedder over an in-memory index. */
  loadDeps?: (snapshot: Snapshot, now: Date) => Promise<RetrievalDeps>;
}

export const INGEST_HELP = `mcp-commonplace ingest: teach your memory what a meeting note says

Usage:
  mcp-commonplace ingest <notes-file> --dir <memory-clone> [options]

What it does
  Reads one note (a Granola note as JSON or copied Markdown, a plain transcript, a release note or a
  decision note; the format is worked out from the content) and tells you what your memory would learn:
  facts it already has, newer values for old facts, disagreements for you to judge, and new facts.
  Nothing is ever deleted or reworded. When a fact changes, the old line stays in its file, marked as
  replaced and closed with an end date.

A dry run is the default
  Without --apply the command only prints the report. It writes nothing: no files, no branch, no commit.
  Read the report first; run it again with --apply when you are happy.

Options
  --dir <memory-clone>   Required. The folder holding your memory. For --apply it must be a git clone of
                         your memory repository, on its base branch, with no uncommitted changes.
  --apply                Put the proposed changes on a NEW branch in that clone and commit them there.
                         Your base branch is never touched; review the branch, then merge it yourself.
  --open-pr              As --apply, then push the branch to origin and open a pull request whose text is
                         the report. Needs the GitHub CLI (gh) installed and signed in (gh auth login).
  --base <branch>        The branch the new branch starts from and the pull request goes into (default main).
  --branch <name>        Name for the new branch (default ingest/<date>-<note file name>). Must not exist yet.
  --report <file>        Write the report to this file instead of printing it.
  --dense                Also match with the local embedding model, which finds the same fact worded
                         differently. Slower, and the first run downloads the model; the default
                         keyword matching is fast and needs no download.
  --actor <name>         Who the new lines are credited to (default ingest).
  --help                 Show this text.

Examples
  mcp-commonplace ingest notes/call.json --dir ~/memory
  mcp-commonplace ingest notes/call.json --dir ~/memory --apply
  mcp-commonplace ingest notes/call.json --dir ~/memory --open-pr
`;

/** The default dense deps are imported only when --dense is given: they pull in the model runtime. */
async function loadLocalDeps(snapshot: Snapshot, now: Date): Promise<RetrievalDeps> {
  const [{ InMemoryVectorIndex, LocalEmbedder }, { syncIndex }, { buildCorpus }] = await Promise.all([
    import("../store/index/local.ts"),
    import("../store/index/sync.ts"),
    import("../core/retrieval/index.ts"),
  ]);
  const embedder = new LocalEmbedder();
  const index = new InMemoryVectorIndex();
  await syncIndex(buildCorpus(snapshot, now), embedder, index);
  return { embedder, index };
}

async function readNote(file: string): Promise<string> {
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    throw new UsageError(`cannot read the notes file ${file}`);
  }
  if (size > MAX_NOTE_BYTES) throw new UsageError(`${file} is ${size} bytes; ingest reads notes up to ${MAX_NOTE_BYTES} bytes`);
  return readFile(file, "utf8");
}

/** A branch-name-safe slug of the note's file name: "06-product-sync.md" becomes "06-product-sync". */
export function slugOf(file: string): string {
  const stem = basename(file).replace(/\.[^.]*$/, "");
  return stem.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "note";
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function describeEdit(e: ChangeSet["edits"][number]): string {
  return e.kind === "append" ? `append to ${e.path}: ${e.candidate.text}` : `supersede in ${e.path}: ${e.candidate.text}`;
}

export async function runIngest(args: string[], io: IngestIo): Promise<number> {
  try {
    return await run(args, io);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`error: ${e.message}\nRun with --help for usage.\n`);
      return 2;
    }
    io.err(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

async function run(args: string[], io: IngestIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        dir: { type: "string" },
        report: { type: "string" },
        apply: { type: "boolean" },
        "open-pr": { type: "boolean" },
        base: { type: "string" },
        branch: { type: "string" },
        dense: { type: "boolean" },
        actor: { type: "string" },
        help: { type: "boolean" },
      },
    });
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.out(INGEST_HELP);
    return 0;
  }
  if (positionals.length !== 1 || !positionals[0]) throw new UsageError("ingest needs exactly one <notes-file>");
  if (!values.dir) throw new UsageError("ingest needs --dir <clone-dir>");
  const noteFile = positionals[0];
  const dir = values.dir;
  const openPr = values["open-pr"] === true;
  const apply = values.apply === true || openPr;
  const base = values.base ?? "main";
  const now = io.now();
  const branch = values.branch ?? `ingest/${isoDay(now)}-${slugOf(noteFile)}`;
  const actor = values.actor ?? "ingest";
  const exec = io.exec ?? defaultExec;

  const text = await readNote(noteFile);
  // With --apply the clone is checked before it is read, so the analysis is of the base tip itself.
  const checked = apply ? await preflight(exec, dir, { base, branch, remote: openPr, wording: { command: "ingest", change: "ingested facts" } }) : undefined;
  const snapshot = await snapshotFromDir(dir);
  const head = await git(exec, dir, ["rev-parse", "HEAD"]);
  if (head.code === 0 && head.stdout.trim()) snapshot.head = head.stdout.trim();
  const deps = values.dense ? await (io.loadDeps ?? loadLocalDeps)(snapshot, now) : undefined;

  const changeSet = await ingestNote({ text, fileName: basename(noteFile) }, snapshot, { now, actor, ...(deps ? { deps } : {}) });
  const changed = changeSet.edits.length > 0;
  // The pull-request wording is only true when a branch is made, which needs something to change.
  const report = renderIngestReport(changeSet, { mode: apply && changed ? "pull-request" : "dry-run" });

  let reportPath = values.report;
  let tempDir: string | undefined;
  try {
    if (checked && changed) {
      const files = applyEdits(snapshot, changeSet.edits, { now, actor });
      const touched = files.length;
      const title = `Ingest ${changeSet.note.sourceId}: ${plural(changeSet.edits.length, "edit", "edits")} in ${plural(touched, "file", "files")}`;
      const body = [`Proposed by mcp-commonplace ingest from ${changeSet.note.sourceId} (${changeSet.note.title}). Review before merging.`, "", ...changeSet.edits.map((e) => `- ${describeEdit(e)}`)].join("\n");
      // The branch comes before the report file, so a failure leaves no report file behind.
      await commitOnBranch(exec, dir, checked, branch, files.map((f) => ({ path: f.path, content: f.after })), { title, body });
      if (reportPath) {
        await writeFile(reportPath, report, "utf8");
        io.err(`Report written to ${reportPath}\n`);
      }
      io.err(`Committed ${plural(changeSet.edits.length, "edit", "edits")} in ${plural(touched, "file", "files")} to branch ${branch}.\n`);
      if (openPr) {
        if (!reportPath) {
          tempDir = await mkdtemp(join(tmpdir(), "ingest-"));
          reportPath = join(tempDir, "report.md");
          await writeFile(reportPath, report, "utf8");
        }
        io.out(`${await pushAndOpenPr(exec, dir, { base, branch, title, bodyFile: reportPath, env: io.env })}\n`);
      } else if (!values.report) {
        io.out(report);
      }
    } else {
      if (apply) io.err("Nothing to change automatically, so no branch or pull request was made.\n");
      if (reportPath) {
        await writeFile(reportPath, report, "utf8");
        io.err(`Report written to ${reportPath}\n`);
      } else {
        io.out(report);
      }
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
  return 0;
}
