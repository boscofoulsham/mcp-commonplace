// Shared by setup.ts (the main instance) and new-instance.ts (a second, separate one): the local config files,
// the Wrangler calls that create resources, the redirect hosts, deploying and the secrets.
// Wrangler signs in through the browser (`wrangler login`); no Cloudflare API token is asked for.
// Secret values are typed into Wrangler's own hidden prompt: these scripts never read them.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_REDIRECT_HOSTS } from "../src/worker/config.ts";
import { parseHosts } from "../src/worker/allowlist.ts";
import { allValues, getNote, getValue, real, removeBinding, setNote, setTop, setVar, upsertBinding, withObjects, withTriggers } from "./toml-config.ts";

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const MAIN_WORKER = "mcp-commonplace";

export class ScriptError extends Error {}
export const fail = (message: string): never => {
  throw new ScriptError(message);
};

/**
 * Apps whose redirect host is documented by their vendor and is not already allowed by default (see
 * docs/clients.md). Apps whose host is only reported by third parties are deliberately not listed: the owner
 * adds those by hand with --allow-host, after reading the host from their own sign-in.
 */
export const APP_HOSTS: Readonly<Record<string, string>> = { chatgpt: "chatgpt.com" };

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function redirectHosts(current: string | undefined, apps: string[], add: string[], remove: string[]): string {
  const hosts = new Set(parseHosts(real(current) ?? DEFAULT_REDIRECT_HOSTS));
  for (const app of apps) {
    hosts.add(APP_HOSTS[app] ?? fail(`--allow-app knows only: ${Object.keys(APP_HOSTS).join(", ")}. For other apps see docs/clients.md and use --allow-host.`));
  }
  for (const h of add) {
    if (!HOST.test(h.toLowerCase())) fail(`--allow-host takes a bare hostname such as example.com (got "${h}")`);
    hosts.add(h.toLowerCase());
  }
  for (const h of remove) hosts.delete(h.toLowerCase());
  if (hosts.size === 0) fail("at least one redirect host must remain");
  return [...hosts].join(",");
}

export const checks = {
  githubIds: (v: string): boolean => /^[0-9]+(,[0-9]+)*$/.test(v),
  repo: (v: string): boolean => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v),
  kvId: (v: string): boolean => /^[0-9a-f]{32}$/.test(v),
  url: (v: string): boolean => /^https:\/\/[a-z0-9.-]+$/.test(v),
  clientId: (v: string): boolean => /^[A-Za-z0-9._-]{8,64}$/.test(v),
};

// ---------------------------------------------------------------- local config files

export interface LocalConfig {
  file: string;
  worker?: string | undefined;
  url?: string | undefined;
  repo?: string | undefined;
  clientId?: string | undefined;
  kv: string[];
  d1: string[];
  d1Names: string[];
  vectorize: string[];
}

export function describeConfig(file: string, text: string): LocalConfig {
  const reals = (values: string[]): string[] => values.filter((v) => real(v) !== undefined);
  const resource = real(getValue(text, "vars", "MCP_RESOURCE"));
  return {
    file,
    worker: real(getValue(text, "", "name")),
    url: resource?.replace(/\/mcp$/, ""),
    repo: real(getValue(text, "vars", "MEMORY_REPO")),
    clientId: getNote(text, "github_client_id"),
    kv: reals(allValues(text, "kv_namespaces", "id")),
    d1: reals(allValues(text, "d1_databases", "database_id")),
    d1Names: reals(allValues(text, "d1_databases", "database_name")),
    vectorize: reals(allValues(text, "vectorize", "index_name")),
  };
}

/** wrangler.toml (when someone filled it in) and every wrangler.<name>.toml next to it. */
export function localConfigs(root: string): LocalConfig[] {
  return readdirSync(root)
    .filter((f) => /^wrangler(\.[A-Za-z0-9_-]+)?\.toml$/.test(f))
    .sort()
    .map((f) => describeConfig(f, readFileSync(join(root, f), "utf8")));
}

/** A config file that is saved after every change, so a failed run can be started again. */
export class ConfigFile {
  readonly path: string;
  readonly name: string;
  readonly existed: boolean;
  text: string;
  readonly #template: string;

  constructor(root: string, name: string) {
    this.name = name;
    this.path = join(root, name);
    this.existed = existsSync(this.path);
    this.#template = join(root, "wrangler.toml");
    this.text = readFileSync(this.existed ? this.path : this.#template, "utf8");
  }

  update(change: (text: string) => string): void {
    this.text = change(this.text);
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, this.text);
    renameSync(tmp, this.path);
  }

  var(key: string): string | undefined {
    return real(getValue(this.text, "vars", key));
  }

  binding(table: "kv_namespaces" | "d1_databases" | "vectorize", binding: string, key: string): string | undefined {
    return real(getValue(this.text, table, key, ["binding", binding]));
  }

  setVar(key: string, value: string): void {
    this.update((t) => setVar(t, key, value));
  }

  setName(worker: string): void {
    this.update((t) => setTop(t, "name", worker));
  }

  note(key: string, value: string): void {
    this.update((t) => setNote(t, key, value));
  }

  /** Add the memory object (src/worker/engine.ts) and the nightly schedule to a config written before there were any. */
  addNewParts(): void {
    const template = readFileSync(this.#template, "utf8");
    this.update((t) => withTriggers(withObjects(t, template), template));
  }

  /** Take out template bindings that were never filled in, so Wrangler does not see placeholders. */
  dropUnfilled(): void {
    this.update((t) => {
      let out = t;
      for (const [table, binding, key] of [["d1_databases", "RUNS_DB", "database_id"], ["kv_namespaces", "INDEX_KV", "id"]] as const) {
        const value = getValue(out, table, key, ["binding", binding]);
        if (value !== undefined && real(value) === undefined) out = removeBinding(out, table, binding);
      }
      return out;
    });
  }
}

// ---------------------------------------------------------------- Wrangler

export interface Run {
  status: number;
  /** Standard output only: Wrangler puts warnings on stderr, and they must never be read as data. */
  out: string;
  /** Both streams, for error messages. */
  all: string;
}

export class Wrangler {
  private readonly command: string[];
  private readonly cwd: string;

  constructor(cwd: string) {
    this.cwd = cwd;
    this.command = (process.env.WRANGLER ?? "npx --yes wrangler").split(" ").filter((p) => p !== "");
  }

  get text(): string {
    return this.command.join(" ");
  }

  run(args: string[], input?: string): Run {
    const [bin, ...rest] = this.command;
    const r = spawnSync(bin as string, [...rest, ...args], { cwd: this.cwd, encoding: "utf8", ...(input === undefined ? {} : { input }) });
    const out = r.stdout ?? "";
    return { status: r.status ?? 1, out, all: `${out}${r.stderr ?? ""}${r.error ? r.error.message : ""}` };
  }

  /** Wrangler talks to the user itself (browser sign-in, hidden secret prompt). */
  interactive(args: string[]): number {
    const [bin, ...rest] = this.command;
    return spawnSync(bin as string, [...rest, ...args], { cwd: this.cwd, stdio: "inherit" }).status ?? 1;
  }

  signIn(): void {
    console.log("== Cloudflare sign-in (in the browser; no API token is needed)");
    if (this.run(["whoami", "--json"]).status !== 0 && this.interactive(["login"]) !== 0) fail("Cloudflare sign-in failed");
  }

  /** A JSON array from a list command; anything else is an error, never "empty". */
  list(args: string[]): Record<string, unknown>[] {
    const r = this.run(args);
    const at = r.out.search(/^\[/m);
    if (r.status === 0 && at >= 0) {
      try {
        return JSON.parse(r.out.slice(at, r.out.lastIndexOf("]") + 1)) as Record<string, unknown>[];
      } catch {
        // falls through to the error below
      }
    }
    return fail(`could not read the output of: ${this.text} ${args.join(" ")}\n${r.all}`);
  }

  kvTitles(): string[] {
    return this.list(["kv", "namespace", "list"]).map((n) => String(n.title));
  }

  d1Databases(): { name: string; id: string }[] {
    return this.list(["d1", "list", "--json"]).map((d) => ({ name: String(d.name), id: String(d.uuid) }));
  }

  vectorizeIndexes(): string[] {
    return this.list(["vectorize", "list", "--json"]).map((v) => String(v.name));
  }

  private create(args: string[], id: RegExp, what: string): string {
    const r = this.run([...args, "--no-update-config"]);
    const found = r.status === 0 ? id.exec(r.out)?.[0] : undefined;
    return found ?? fail(`could not create ${what}\n${r.all}`);
  }

  createKv(title: string): string {
    return this.create(["kv", "namespace", "create", title], /\b[0-9a-f]{32}\b/, `the KV namespace ${title}`);
  }

  createD1(name: string): string {
    return this.create(["d1", "create", name], /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/, `the D1 database ${name}`);
  }

  createVectorize(name: string): void {
    const r = this.run(["vectorize", "create", name, "--dimensions=384", "--metric=cosine", "--no-update-config"]);
    if (r.status !== 0 && !/already[ _]exists|duplicate/i.test(r.all)) fail(`could not create the Vectorize index ${name}\n${r.all}`);
  }

  deploy(config: string): string {
    const r = this.run(["deploy", "-c", config]);
    if (r.status !== 0) fail(`deploy failed\n${r.all}`);
    return r.out;
  }

  secretNames(config: string): string[] {
    const r = this.run(["secret", "list", "-c", config, "--format", "json"]);
    return r.status === 0 ? [...r.out.matchAll(/"name":\s*"([A-Z0-9_]+)"/g)].map((m) => m[1] as string) : [];
  }
}

// ---------------------------------------------------------------- resources

export interface Plan {
  d1Name: string;
  kvTitle: string;
  indexKvTitle: string;
  vectorizeName: string;
}

/** Create whatever the config does not name yet. Each id is saved the moment it exists. */
export function provision(w: Wrangler, cfg: ConfigFile, plan: Plan, opts: { kvId?: string | undefined; runs: boolean; hybrid: boolean; reuseD1: boolean }): void {
  const kvBinding = (binding: string, id: string): void => cfg.update((t) => upsertBinding(t, { table: "kv_namespaces", binding, values: { id } }));
  if (opts.kvId) kvBinding("OAUTH_KV", opts.kvId);
  else if (!cfg.binding("kv_namespaces", "OAUTH_KV", "id")) {
    console.log(`== Creating the KV namespace ${plan.kvTitle}`);
    kvBinding("OAUTH_KV", w.createKv(plan.kvTitle));
  }

  if (opts.runs && !cfg.binding("d1_databases", "RUNS_DB", "database_id")) {
    const existing = opts.reuseD1 ? w.d1Databases().find((d) => d.name === plan.d1Name)?.id : undefined;
    console.log(`== ${existing ? "Using the existing" : "Creating the"} D1 database ${plan.d1Name} (live run state)`);
    const id = existing ?? w.createD1(plan.d1Name);
    cfg.update((t) => upsertBinding(t, { table: "d1_databases", binding: "RUNS_DB", values: { database_name: plan.d1Name, database_id: id } }));
  }

  if (opts.hybrid) {
    if (!cfg.binding("vectorize", "VECTORIZE", "index_name")) {
      console.log(`== Creating the Vectorize index ${plan.vectorizeName}`);
      w.createVectorize(plan.vectorizeName);
      cfg.update((t) => upsertBinding(t, { table: "vectorize", binding: "VECTORIZE", values: { index_name: plan.vectorizeName } }));
    }
    if (!cfg.binding("kv_namespaces", "INDEX_KV", "id")) {
      console.log(`== Creating the KV namespace ${plan.indexKvTitle}`);
      kvBinding("INDEX_KV", w.createKv(plan.indexKvTitle));
    }
    cfg.update((t) => upsertBinding(t, { table: "ai", binding: "AI", values: {} }));
  }
  cfg.dropUnfilled();
  cfg.addNewParts();
}

/** The Worker's URL: given, already in the config, or learnt from a first deploy. */
export function resolveUrl(w: Wrangler, cfg: ConfigFile, given: string | undefined): string {
  let url = given ?? cfg.var("MCP_RESOURCE")?.replace(/\/mcp$/, "");
  if (!url) {
    console.log("== First deploy (to learn the URL)");
    const out = w.deploy(cfg.name);
    url = /https:\/\/[a-z0-9.-]+\.workers\.dev/.exec(out)?.[0] ?? fail(`could not read the workers.dev URL from the deploy output\n${out}`);
  }
  cfg.setVar("MCP_RESOURCE", `${url}/mcp`);
  return url;
}

/** The short name, when `config` belongs to an instance made by new-instance.ts. */
function instanceName(config: LocalConfig): string | undefined {
  const name = /^wrangler\.(.+)\.toml$/.exec(config.file)?.[1];
  return name !== undefined && config.worker === `${MAIN_WORKER}-${name}` ? name : undefined;
}

/**
 * How to let another app sign in to the server at `url` (its /mcp address). Each instance has its own redirect
 * hosts, so the advice must name the right one: by its URL in a local config, else by the address
 * new-instance.ts gives a Worker, else by the connector name; anything else is taken to be the main instance.
 */
export function allowCommand(root: string, url: string, connector: string, flags: string): string {
  const base = url.replace(/\/mcp$/, "");
  const config = localConfigs(root).find((c) => c.url === base);
  const name = config
    ? instanceName(config)
    : (new RegExp(`^https://${MAIN_WORKER}-([a-z0-9-]+)\\.[a-z0-9-]+\\.workers\\.dev$`).exec(base)?.[1] ?? /^commonplace-(.+)$/.exec(connector)?.[1]);
  if (name !== undefined) return `node scripts/new-instance.ts --name ${name} ${flags}`;
  if (config && config.file !== "wrangler.local.toml" && config.file !== "wrangler.toml") {
    return `add the host to ALLOWED_REDIRECT_HOSTS in ${config.file}, then npx wrangler deploy -c ${config.file}`;
  }
  return `scripts/setup.sh ${flags}`;
}

export function secrets(w: Wrangler, cfg: ConfigFile, url: string, clientId: string | undefined, reset: boolean): void {
  console.log("== Secrets (stored by Cloudflare; typed into Wrangler's hidden prompt, never into this script)");
  const have = reset ? [] : w.secretNames(cfg.name);
  console.log(`   The GitHub OAuth app's callback URL must be: ${url}/callback`);
  for (const name of ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "MEMORY_GITHUB_TOKEN"]) {
    const args = ["secret", "put", name, "-c", cfg.name];
    if (name === "GITHUB_CLIENT_ID" && clientId) {
      const r = w.run(args, clientId);
      if (r.status !== 0) fail(`could not set ${name}\n${r.all}`);
      cfg.note("github_client_id", clientId);
    } else if (have.includes(name)) {
      console.log(`   ${name} is already set (use --reset-secrets to replace it)`);
      continue;
    } else if (w.interactive(args) !== 0) fail(`could not set ${name}`);
    console.log(`   ${name} set`);
  }
}

export function checkLive(w: Wrangler, cfg: ConfigFile, url: string): void {
  console.log("== Checking the live server");
  const r = spawnSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", `${url}/mcp`], { encoding: "utf8" });
  const code = (r.stdout ?? "").trim();
  if (code !== "401") fail(`Unexpected HTTP ${code || "(no answer)"} from ${url}/mcp. Run: ${w.text} tail -c ${cfg.name}   (it lists missing settings by name)`);
  console.log(`OK: ${url}/mcp answers 401 and asks for sign-in, as it should.`);
}

export async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Run a script's main function, printing expected failures as one line and no stack. */
export async function cli(prefix: string, main: () => Promise<void> | void): Promise<void> {
  try {
    await main();
  } catch (err) {
    const expected = err instanceof ScriptError || (err as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
    if (!expected) throw err;
    console.error(`${prefix}: ${(err as Error).message}`);
    process.exit(1);
  }
}
