// Runs as the [build] command in the tracked wrangler.toml. It stops a bare `npx wrangler deploy`: that file holds
// placeholders only, so deploying it would replace a live Worker's settings with them. Wrangler runs the build
// command before it uploads anything, and a failing build command ends the deploy.
//
// It lets through `wrangler dev`, any `--dry-run`, and a deploy of another config file (`-c wrangler.local.toml`,
// which scripts/setup.sh and docs/setup.md use; copies of wrangler.toml carry this command with them). It warns, and
// goes on, when such a file was written before there was a memory object.
// Wrangler tells a build command only which command is running (WRANGLER_COMMAND), so the flags are read from the
// parent processes' command lines: /proc on Linux, `ps` elsewhere. Where neither works (Windows), it refuses.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface GuardInput {
  /** WRANGLER_COMMAND: "dev", "deploy", "versions upload" and so on. */
  command: string | undefined;
  /** The wrangler process's arguments, or null when they could not be read. */
  argv: readonly string[] | null;
  /** Text of the tracked wrangler.toml. */
  toml: string;
}

/** The value of -c or --config in any of the forms yargs accepts. */
function configFlag(argv: readonly string[]): string | undefined {
  for (const [i, arg] of argv.entries()) {
    if (arg === "-c" || arg === "--config") return argv[i + 1];
    const joined = /^(?:--config=|-c=?)(.+)$/.exec(arg);
    if (joined) return joined[1];
  }
  return undefined;
}

export function hasPlaceholder(toml: string): boolean {
  return toml.split("\n").some((line) => !line.trimStart().startsWith("#") && /<[^<>]+>/.test(line));
}

/** Why this deploy must stop, or null to let it run. */
export function refusal(input: GuardInput): string | null {
  if (input.command === undefined || !/deploy|upload|preview/.test(input.command)) return null;
  if (!hasPlaceholder(input.toml)) return null;
  const stop =
    "Stopped: wrangler.toml in this repo holds placeholders only, so deploying it would overwrite the live Worker's settings.\n" +
    "From Workers Builds, set the deploy command to: npm run deploy:live (docs/deploy.md).\n" +
    "From your own machine, deploy your own config: npx wrangler deploy -c wrangler.local.toml (docs/setup.md).";
  if (input.argv === null) {
    return `${stop}\nThis system does not let the guard read Wrangler's flags. If you did use your own config, delete the [build] block from your copy and run it again.`;
  }
  if (input.argv.some((a) => a === "--dry-run" || a === "--dry-run=true" || a === "--dryRun")) return null;
  const config = configFlag(input.argv);
  return config !== undefined && resolve(config) !== resolve("wrangler.toml") ? null : stop;
}

/**
 * What to say about a deploy of your own config that lacks the memory object, or null. That deploy works, but without
 * memory_brief. `read` gives a file's text, or null when it cannot be read.
 */
export function warning(input: GuardInput, read: (path: string) => string | null): string | null {
  if (input.command === undefined || !/deploy|upload|preview/.test(input.command)) return null;
  const config = configFlag(input.argv ?? []);
  if (!config?.endsWith(".toml") || resolve(config) === resolve("wrangler.toml")) return null;
  const text = read(config)?.replace(/^\s*#.*$/gm, "");
  if (text === undefined || (/^\s*class_name\s*=\s*["']MemoryEngine["']/m.test(text) && /^\s*new_sqlite_classes\s*=\s*\[[^\]]*["']MemoryEngine["']/m.test(text))) return null;
  return (
    `Warning: ${basename(config)} has no memory object, so this Worker will not offer memory_brief and does all work within the plan's CPU limit for Workers.\n` +
    "To add it, run scripts/setup.sh (main instance) or scripts/new-instance.ts --name <name> (a second one) again; both keep your settings.\n" +
    "Or copy the [[durable_objects.bindings]] and [[migrations]] blocks from wrangler.toml into your file and deploy again."
  );
}

function parentOf(pid: number): { ppid: number; argv: string[] } {
  if (existsSync(`/proc/${pid}/cmdline`)) {
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    return { ppid: Number(/^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0), argv };
  }
  const line = execFileSync("ps", ["-o", "ppid=,args=", "-p", String(pid)], { encoding: "utf8" }).trim().split(/\s+/);
  return { ppid: Number(line[0]), argv: line.slice(1) };
}

/** Arguments of the nearest parent process that is Wrangler itself, or null. */
function wranglerArgv(): string[] | null {
  try {
    let pid = process.ppid;
    for (let depth = 0; depth < 8 && pid > 1; depth++) {
      const { ppid, argv } = parentOf(pid);
      const at = argv.findIndex((a) => /^wrangler(\.js)?$/.test(basename(a)) || a.endsWith("wrangler-dist/cli.js"));
      // `sh -c "wrangler deploy"` is a shell around it, not Wrangler: there the name is inside one longer argument.
      if (at !== -1) return argv.slice(at + 1);
      pid = ppid;
    }
  } catch {
    // Not readable on this system.
  }
  return null;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = { command: process.env.WRANGLER_COMMAND, argv: wranglerArgv(), toml: readFileSync("wrangler.toml", "utf8") };
  const reason = refusal(input);
  if (reason !== null) {
    console.error(reason);
    process.exitCode = 1;
  } else {
    const note = warning(input, (path) => (existsSync(path) ? readFileSync(path, "utf8") : null));
    if (note !== null) console.warn(note);
  }
}
