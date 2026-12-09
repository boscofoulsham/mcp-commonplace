#!/usr/bin/env node
// mcp-commonplace command line: import, brief, stdio, reindex, consolidate, ingest.
import { execFile } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildBrief, snapshotFromDir } from "./brief.ts";
import { importExport, renderImportReport } from "./import.ts";

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Record<string, string | undefined>;
  platform: string;
  now: () => Date;
  /** Pipe text to the clipboard (macOS pbcopy). */
  copy: (text: string) => Promise<void>;
}

class UsageError extends Error {}

const HELP = `mcp-commonplace: one shared memory for your AI agents

Usage:
  mcp-commonplace import <export-dir> --out <clone-dir> [--client import] [--dry-run] [--report <file>]
  mcp-commonplace brief (--dir <clone-dir> | --repo owner/name) [--max-chars 1500] [--include-contact] [--copy]
  mcp-commonplace stdio --repo owner/name [--branch main] [--client claude-code-local] [--lexical]
  mcp-commonplace reindex --dir <clone-dir> [--cache <dir>] [--check]
  mcp-commonplace consolidate --dir <clone-dir> [--report <file>] [--apply | --open-pr] [--base main]
                              [--branch consolidate/YYYY-MM-DD] [--dense] [--all] [--fail-on-findings]
  mcp-commonplace ingest <notes-file> --dir <clone-dir> [--report <file>] [--apply | --open-pr] [--base main]
                         [--branch ingest/YYYY-MM-DD-<name>] [--dense] [--actor ingest]
  mcp-commonplace --help | --version

Environment:
  MEMORY_GITHUB_TOKEN    GitHub token for the private memory repo (also GITHUB_TOKEN for brief)
  MCP_COMMONPLACE_CACHE  Model and embedding cache for stdio and reindex (default ~/.cache/mcp-commonplace)
`;

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function defaultIo(): CliIo {
  return {
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
    env: process.env,
    platform: process.platform,
    now: () => new Date(),
    copy: (text) =>
      new Promise((resolve, reject) => {
        const child = execFile("pbcopy", (e) => (e ? reject(e) : resolve()));
        child.stdin?.end(text);
      }),
  };
}

function parse<T extends Record<string, { type: "string" | "boolean" }>>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
}

async function cmdImport(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, {
    out: { type: "string" },
    client: { type: "string" },
    "dry-run": { type: "boolean" },
    report: { type: "string" },
  });
  const from = positionals[0];
  if (!from || positionals.length > 1) throw new UsageError("import needs exactly one <export-dir>");
  if (!values.out) throw new UsageError("import needs --out <clone-dir>");
  const report = await importExport({ from, to: values.out, client: values.client, dryRun: values["dry-run"], now: io.now() });
  const text = renderImportReport(report);
  if (values.report) {
    writeFileSync(values.report, text, "utf8");
    io.err(`Report written to ${values.report}\n`);
  } else {
    io.out(text);
  }
  return 0;
}

async function cmdBrief(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, {
    dir: { type: "string" },
    repo: { type: "string" },
    "max-chars": { type: "string" },
    "include-contact": { type: "boolean" },
    copy: { type: "boolean" },
  });
  if (positionals.length > 0) throw new UsageError(`unexpected argument: ${positionals[0]}`);
  if (!values.dir === !values.repo) throw new UsageError("brief needs exactly one of --dir or --repo");
  let maxChars = 1500;
  if (values["max-chars"] !== undefined) {
    maxChars = Number(values["max-chars"]);
    if (!Number.isInteger(maxChars) || maxChars < 100) throw new UsageError("--max-chars must be a whole number of at least 100");
  }
  let snapshot;
  if (values.dir) {
    snapshot = await snapshotFromDir(values.dir);
  } else {
    const repoArg = values.repo ?? "";
    const [owner, repo, ...rest] = repoArg.split("/");
    if (!owner || !repo || rest.length > 0) throw new UsageError("--repo must look like owner/name");
    const token = io.env.MEMORY_GITHUB_TOKEN ?? io.env.GITHUB_TOKEN;
    if (!token) throw new UsageError("set MEMORY_GITHUB_TOKEN (or GITHUB_TOKEN) to use --repo");
    const { GitHubStore } = await import("../store/github.ts");
    snapshot = await new GitHubStore({ owner, repo, token }).snapshot();
  }
  const brief = buildBrief(snapshot, { maxChars, now: io.now(), includeContact: values["include-contact"] === true });
  io.out(brief + "\n");
  if (values.copy) {
    if (io.platform === "darwin") {
      await io.copy(brief);
      io.err("Copied to the clipboard.\n");
    } else {
      io.err("Note: --copy only works on macOS (pbcopy); copy the text above by hand.\n");
    }
  }
  return 0;
}

async function cmdStdio(args: string[], io: CliIo): Promise<number> {
  const { values, positionals } = parse(args, {
    repo: { type: "string" },
    branch: { type: "string" },
    client: { type: "string" },
    lexical: { type: "boolean" },
  });
  if (positionals.length > 0) throw new UsageError(`unexpected argument: ${positionals[0]}`);
  if (!values.repo) throw new UsageError("stdio needs --repo owner/name");
  const token = io.env.MEMORY_GITHUB_TOKEN;
  if (!token) throw new UsageError("set MEMORY_GITHUB_TOKEN to run the stdio server");
  const { runStdio } = await import("./stdio.ts");
  await runStdio({
    token,
    repo: values.repo,
    branch: values.branch,
    client: values.client,
    version: readVersion(),
    lexical: values.lexical === true,
  });
  return 0;
}

export async function main(argv: string[], io: CliIo = defaultIo()): Promise<number> {
  try {
    const [cmd, ...rest] = argv;
    if (cmd === undefined || cmd === "--help" || cmd === "-h" || cmd === "help") {
      io.out(HELP);
      return cmd === undefined ? 2 : 0;
    }
    if (cmd === "--version" || cmd === "-v") {
      io.out(readVersion() + "\n");
      return 0;
    }
    if (rest.includes("--help") || rest.includes("-h")) {
      if (cmd === "ingest") {
        io.out((await import("./ingest.ts")).INGEST_HELP);
        return 0;
      }
      io.out(HELP);
      return 0;
    }
    if (cmd === "import") return await cmdImport(rest, io);
    if (cmd === "brief") return await cmdBrief(rest, io);
    if (cmd === "stdio") return await cmdStdio(rest, io);
    if (cmd === "reindex") {
      const { runReindex } = await import("./reindex.ts");
      return await runReindex(rest, io);
    }
    if (cmd === "ingest") {
      const { runIngest } = await import("./ingest.ts");
      return await runIngest(rest, io);
    }
    if (cmd === "consolidate") {
      const { runConsolidate } = await import("./consolidate.ts");
      return await runConsolidate(rest, io);
    }
    throw new UsageError(`unknown command "${cmd}"`);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`error: ${e.message}\nRun with --help for usage.\n`);
      return 2;
    }
    io.err(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

// Run only when executed directly, not when imported by tests.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    // The stdio server keeps running until stdin closes; only exit for finished commands.
    if (process.argv[2] !== "stdio" || code !== 0) process.exitCode = code;
  });
}
