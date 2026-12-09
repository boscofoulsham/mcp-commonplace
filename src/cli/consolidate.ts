// `mcp-commonplace consolidate`: run the consolidation pass over a clone of the memory repo, print
// or save the report and, with --apply, put the proposed edits on a NEW branch cut from the tip of
// the base branch (never on the base branch itself). With --open-pr the branch is pushed and a pull request opened through the gh CLI.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { consolidate } from "../core/consolidate/index.ts";
import { planChanges } from "../core/consolidate/patch.ts";
import { modelNote, renderReport } from "../core/consolidate/report.ts";
import type { ConsolidationReport, ProposedChange } from "../core/consolidate/types.ts";
import { isoDay } from "../core/temporal.ts";
import type { Embedder } from "../core/types.ts";
import { snapshotFromDir } from "./brief.ts";
import { commitOnBranch, git, preflight, pushAndOpenPr, UsageError, defaultExec, type ExecFn, type Preflight } from "./git-branch.ts";

export { defaultExec };
export type { ExecFn, ExecResult } from "./git-branch.ts";

export interface ConsolidateIo {
  out: (text: string) => void;
  err: (text: string) => void;
  now: () => Date;
  env: Record<string, string | undefined>;
  /** Runs git and gh. Default: node:child_process. Tests inject a fake gh. */
  exec?: ExecFn;
  /** Loads the dense embedder for --dense. Default: dynamic import of src/store/index/local.ts. */
  loadEmbedder?: () => Promise<Embedder>;
}

/** The default embedder is imported only when --dense is given: it pulls in the model runtime. */
async function loadLocalEmbedder(): Promise<Embedder> {
  const specifier = "../store/index/local.ts";
  const mod = (await import(specifier)) as { LocalEmbedder?: new () => Embedder };
  if (typeof mod.LocalEmbedder !== "function") throw new Error("the local embedder is not available in this build");
  return new mod.LocalEmbedder();
}

export const CONSOLIDATE_HELP = `Usage:
  mcp-commonplace consolidate --dir <clone-dir> [--report <file>] [--dense] [--all] [--fail-on-findings]
                              [--apply [--base main] [--branch consolidate/YYYY-MM-DD] [--open-pr]]

Default is a dry run: prints the report and changes nothing. --apply writes the proposed edits to a new
branch in the clone and commits them there; the base branch is never touched. --apply needs a clean clone
whose HEAD is the tip of the base branch (--base, default main; origin/<base> if there is no local branch),
so the branch holds only the tidy-up; that tree is the one analysed. --open-pr (which implies
--apply) also pushes the branch to origin and opens a pull request with gh. The branch must be new: it is
refused if it is the base branch, the remote's default branch, or already exists here or on origin.
--all lists every finding in the report instead of a summary of the long sections.
`;

function summary(report: ConsolidationReport, changes: ProposedChange[]): string {
  const edited = changes.reduce((n, c) => n + c.edits.length, 0);
  return `${report.duplicates.length} duplicates, ${report.conflicts.length} conflicts, ${report.supersedeCandidates.length} possible updates, ${report.stale.length} past review; ${edited} line edits proposed in ${changes.length} files`;
}

const WORDING = { command: "consolidation", change: "tidy-up" };

/** Puts the changes on a new branch cut from the verified base tip and commits them there. Returns the commit message title. */
async function applyOnBranch(
  exec: ExecFn,
  dir: string,
  checked: Preflight,
  branch: string,
  changes: ProposedChange[],
  report: ConsolidationReport,
): Promise<{ title: string }> {
  const edited = changes.reduce((n, c) => n + c.edits.length, 0);
  const title = `Memory tidy-up ${report.stats.today}: ${edited} ${edited === 1 ? "line" : "lines"} in ${changes.length} ${changes.length === 1 ? "file" : "files"}`;
  const body = [
    `Proposed by mcp-commonplace consolidate. ${modelNote(report.stats.embedder)} Review before merging.`,
    "",
    ...changes.flatMap((c) => c.edits.map((e) => `- ${c.path}:${e.line} ${e.note}`)),
  ].join("\n");
  await commitOnBranch(exec, dir, checked, branch, changes.map((c) => ({ path: c.path, content: c.after })), { title, body });
  return { title };
}

export async function runConsolidate(args: string[], io: ConsolidateIo): Promise<number> {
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

async function run(args: string[], io: ConsolidateIo): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      allowPositionals: false,
      strict: true,
      options: {
        dir: { type: "string" },
        report: { type: "string" },
        apply: { type: "boolean" },
        "open-pr": { type: "boolean" },
        base: { type: "string" },
        branch: { type: "string" },
        dense: { type: "boolean" },
        all: { type: "boolean" },
        "fail-on-findings": { type: "boolean" },
        help: { type: "boolean" },
      },
    }));
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  if (values.help) {
    io.out(CONSOLIDATE_HELP);
    return 0;
  }
  if (!values.dir) throw new UsageError("consolidate needs --dir <clone-dir>");
  const dir = values.dir;
  const openPr = values["open-pr"] === true;
  const apply = values.apply === true || openPr;
  const base = values.base ?? "main";
  const now = io.now();
  const branch = values.branch ?? `consolidate/${isoDay(now)}`;
  const exec = io.exec ?? defaultExec;

  // With --apply the clone is checked before it is read, so the analysis is of the base tip itself.
  const checked = apply ? await preflight(exec, dir, { base, branch, remote: openPr, wording: WORDING }) : undefined;
  const snapshot = await snapshotFromDir(dir);
  const head = await git(exec, dir, ["rev-parse", "HEAD"]);
  if (head.code === 0 && head.stdout.trim()) snapshot.head = head.stdout.trim();
  const embedder = values.dense ? await (io.loadEmbedder ?? loadLocalEmbedder)() : undefined;

  const report = await consolidate(snapshot, { now, embedder });
  const plan = planChanges(snapshot, report, { now });
  const changes = plan.changes;
  // The pull-request wording is only true when a branch is made, which needs something to change.
  const text = renderReport(report, plan, { mode: apply && changes.length > 0 ? "pull-request" : "dry-run", all: values.all === true });
  const findings = report.duplicates.length + report.conflicts.length + report.supersedeCandidates.length + report.stale.length;
  const exitCode = values["fail-on-findings"] && findings > 0 ? 1 : 0;

  let reportPath = values.report;
  let tempDir: string | undefined;
  try {
    if (checked && changes.length > 0) {
      // The branch comes before the report file, so a failure leaves no report file behind.
      const { title } = await applyOnBranch(exec, dir, checked, branch, changes, report);
      if (reportPath) {
        await writeFile(reportPath, text, "utf8");
        io.err(`Report written to ${reportPath}\n`);
      }
      io.err(`Committed ${summary(report, changes)} to branch ${branch}.\n`);
      if (openPr) {
        if (!reportPath) {
          tempDir = await mkdtemp(join(tmpdir(), "consolidate-"));
          reportPath = join(tempDir, "report.md");
          await writeFile(reportPath, text, "utf8");
        }
        const url = await pushAndOpenPr(exec, dir, { base, branch, title, bodyFile: reportPath, env: io.env });
        io.out(`${url}\n`);
      } else if (!values.report) {
        io.out(text);
      }
    } else {
      if (apply) io.err("Nothing to change automatically, so no branch or pull request was made.\n");
      if (reportPath) {
        await writeFile(reportPath, text, "utf8");
        io.err(`Report written to ${reportPath}\n`);
      } else {
        io.out(text);
      }
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
  return exitCode;
}
