// Fakes for the setup scripts: a temporary copy of the repo's scripts, a temporary HOME, and stand-ins for
// wrangler, curl, gh and claude on PATH. Nothing here talks to Cloudflare, GitHub or any app.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

const WRANGLER = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const file = process.env.FAKE_STATE;
const s = JSON.parse(fs.readFileSync(file, "utf8"));
s.calls.push(args.join(" "));
// The real one prints this on stderr with every command when HTTPS_PROXY is set.
process.stderr.write("\\u25b2 [WARNING] Proxy environment variables detected. We'll use your proxy for fetch requests.\\n[WARNING] [again]\\n");
const save = () => fs.writeFileSync(file, JSON.stringify(s));
const done = (out, code = 0) => { save(); process.stdout.write(out); process.exit(code); };
const [a, b, c] = args;
const config = () => args[args.indexOf("-c") + 1];
const workerOf = () => /^name = "([^"]+)"/m.exec(fs.readFileSync(config(), "utf8"))[1];
const next = () => String(++s.counter);
if (a === "whoami") done("{}", s.signedOut ? 1 : 0);
if (a === "login") { s.signedOut = false; done(""); }
if (a === "kv" && c === "list") done(JSON.stringify(s.kv, null, 2));
if (a === "kv" && c === "create") {
  const title = args[3];
  if (s.kv.some((n) => n.title === title)) done("a namespace with this title already exists", 1);
  const id = next().padStart(32, "a");
  s.kv.push({ id, title });
  done('id = "' + id + '"\\n');
}
if (a === "d1" && b === "list") done(JSON.stringify(s.d1, null, 2));
if (a === "d1" && b === "create") {
  if (s.failD1) done("boom", 1);
  if (s.d1.some((d) => d.name === c)) done("already exists", 1);
  const uuid = "00000000-0000-4000-8000-" + next().padStart(12, "0");
  s.d1.push({ name: c, uuid });
  done('{ "database_id": "' + uuid + '" }\\n');
}
if (a === "vectorize" && b === "list") done(JSON.stringify(s.vectorize.map((name) => ({ name })), null, 2));
if (a === "vectorize" && b === "create") { s.vectorize.push(c); done("created\\n"); }
if (a === "deployments") done("", s.workers.includes(args[args.indexOf("--name") + 1]) ? 0 : 1);
if (a === "deploy") {
  const worker = workerOf();
  if (!s.workers.includes(worker)) s.workers.push(worker);
  if (s.failDeploy) done("Uploaded " + worker + "\\n", 1);
  done("Uploaded\\n  https://" + worker + ".invented.workers.dev\\n");
}
if (a === "secret" && b === "list") done(JSON.stringify((s.secrets[workerOf()] || []).map((name) => ({ name, type: "secret_text" })), null, 2));
if (a === "secret" && b === "put") {
  (s.secrets[workerOf()] ||= []).push(c);
  done("");
}
done("unknown command " + args.join(" "), 1);
`;

const GH = `#!/usr/bin/env node
const s = JSON.parse(require("node:fs").readFileSync(process.env.FAKE_STATE, "utf8"));
const path = process.argv[3];
const repo = s.repos[path.replace(/^repos\\//, "").replace(/\\/contents$/, "")];
if (!repo) { console.error("Not Found"); process.exit(1); }
if (path.endsWith("/contents")) {
  if (repo.files.length === 0) { console.error("This repository is empty."); process.exit(1); }
  console.log(JSON.stringify(repo.files.map((name) => ({ name }))));
} else console.log(JSON.stringify({ private: repo.private }));
`;

const CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path").join(process.env.HOME, ".claude.json");
const args = process.argv.slice(2);
const d = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : {};
d.mcpServers ||= {};
if (args[1] === "add") d.mcpServers[args[args.length - 2]] = { type: "http", url: args[args.length - 1] };
else delete d.mcpServers[args[args.length - 1]];
fs.writeFileSync(path, JSON.stringify(d, null, 2));
`;

export interface State {
  calls: string[];
  counter: number;
  kv: { id: string; title: string }[];
  d1: { name: string; uuid: string }[];
  vectorize: string[];
  workers: string[];
  secrets: Record<string, string[]>;
  repos: Record<string, { private: boolean; files: string[] }>;
  signedOut?: boolean;
  failD1?: boolean;
  /** Upload the Worker, then exit non-zero without printing a URL. */
  failDeploy?: boolean;
}

export class Sandbox {
  readonly dir = mkdtempSync(join(tmpdir(), "commonplace-setup-"));
  readonly repo = join(this.dir, "repo");
  readonly home = join(this.dir, "home");
  readonly bin = join(this.dir, "bin");
  private readonly stateFile = join(this.dir, "state.json");

  constructor() {
    for (const d of [join(this.repo, "node_modules"), join(this.repo, "src/worker"), this.home, this.bin]) mkdirSync(d, { recursive: true });
    cpSync(join(REPO, "scripts"), join(this.repo, "scripts"), { recursive: true });
    for (const f of ["wrangler.toml", "package.json", "src/worker/config.ts", "src/worker/allowlist.ts"]) copyFileSync(join(REPO, f), join(this.repo, f));
    symlinkSync(process.execPath, join(this.bin, "node")); // not its folder: that may hold a real claude
    for (const [name, body] of [["wrangler", WRANGLER], ["gh", GH], ["curl", "#!/bin/sh\nprintf 401\n"]] as const) this.tool(name, body);
    this.state = { calls: [], counter: 0, kv: [], d1: [], vectorize: [], workers: [], secrets: {}, repos: {} };
  }

  tool(name: string, body: string): void {
    const path = join(this.bin, name);
    writeFileSync(path, body);
    chmodSync(path, 0o755);
  }

  fakeClaude(): void {
    this.tool("claude", CLAUDE);
  }

  get state(): State {
    return JSON.parse(readFileSync(this.stateFile, "utf8")) as State;
  }

  set state(s: State) {
    writeFileSync(this.stateFile, JSON.stringify(s));
  }

  change(fn: (s: State) => void): void {
    const s = this.state;
    fn(s);
    this.state = s;
  }

  run(command: string, args: string[]): { status: number; out: string } {
    // A bare environment: nothing from the person running the tests can leak into a script.
    const env = { HOME: this.home, PATH: `${this.bin}:/usr/bin:/bin`, WRANGLER: join(this.bin, "wrangler"), GH: join(this.bin, "gh"), FAKE_STATE: this.stateFile };
    const r = spawnSync(command, args, { cwd: this.dir, env, encoding: "utf8", input: "" });
    return { status: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
  }

  script(name: string, args: string[]): { status: number; out: string } {
    return this.run(process.execPath, [join(this.repo, "scripts", name), ...args]);
  }

  read(path: string): string {
    return readFileSync(path, "utf8");
  }

  config(name = "local"): string {
    return this.read(join(this.repo, `wrangler.${name}.toml`));
  }

  has(path: string): boolean {
    return existsSync(path);
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
