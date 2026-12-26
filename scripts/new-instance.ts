// A second, fully separate instance (for a new job, say): its own Worker, KV namespaces, D1 database, Vectorize
// index, GitHub OAuth app, private memory repo and token, and its own wrangler.<name>.toml (gitignored).
//
//   node scripts/new-instance.ts --name <short name> --github-id <numeric id> --memory-repo <owner/empty-repo> \
//     [--client-id <id of a NEW GitHub OAuth app>] [--main-repo <owner/name>] [--main-url https://<host>] \
//     [--allow-app chatgpt] [--allow-host <host>] [--remove-host <host>] [--no-hybrid] [--no-runs] \
//     [--reset-secrets] [--dry-run]
//
// It refuses to share anything with another local config or the main instance, and never reuses a resource that
// already exists on the account. Run it again to finish a run that stopped half way, or later with only --name and
// the options to change (what the first run left out stays out, unless --hybrid or --runs asks for it).
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import {
  ask, checkLive, checks, cli, ConfigFile, describeConfig, fail, localConfigs, MAIN_WORKER, provision, redirectHosts, resolveUrl, ROOT,
  secrets, Wrangler, type LocalConfig, type Plan,
} from "./instance-lib.ts";
import { getNote } from "./toml-config.ts";

const RESERVED = new Set(["local", "toml", "example", "main", "dev"]);

interface Wanted {
  worker: string;
  repo: string;
  url?: string | undefined;
  clientId?: string | undefined;
  plan: Plan;
}

const same = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

/** Every way the new instance could share something with `others`. */
function clashes(wanted: Wanted, mine: LocalConfig, others: LocalConfig[]): string[] {
  const out: string[] = [];
  for (const o of others) {
    const hit = (what: string, value: string): void => void out.push(`${what} ${value} is already used by ${o.file}`);
    if (same(wanted.worker, o.worker)) hit("Worker name", wanted.worker);
    if (same(wanted.repo, o.repo)) hit("memory repo", wanted.repo);
    for (const url of [wanted.url, mine.url]) if (same(url, o.url)) hit("URL", url as string);
    for (const id of [wanted.clientId, mine.clientId]) if (same(id, o.clientId)) hit("GitHub OAuth app", id as string);
    for (const id of mine.kv) if (o.kv.includes(id)) hit("KV namespace id", id);
    for (const id of mine.d1) if (o.d1.includes(id)) hit("D1 database id", id);
    for (const n of [wanted.plan.d1Name, ...mine.d1Names]) if (o.d1Names.includes(n)) hit("D1 database", n);
    for (const n of [wanted.plan.vectorizeName, ...mine.vectorize]) if (o.vectorize.includes(n)) hit("Vectorize index", n);
  }
  return [...new Set(out)];
}

/** Ask GitHub, through the `gh` CLI if it is signed in, whether the repo is private and, unless this instance already writes to it, holds no memory yet. */
function repoState(repo: string, inUse: boolean): string {
  const gh = (path: string): { ok: boolean; out: string; err: string } => {
    const r = spawnSync(process.env.GH ?? "gh", ["api", path], { encoding: "utf8" });
    return { ok: r.status === 0, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  const info = gh(`repos/${repo}`);
  if (!info.ok) return "not checked (no signed-in gh CLI, or it cannot see the repo)";
  if (!/"private":\s*true/.test(info.out)) fail(`${repo} is not private. A memory repo must be private.`);
  if (inUse) return "private, already in use by this instance";
  const contents = gh(`repos/${repo}/contents`);
  if (!contents.ok) {
    return /empty/i.test(contents.out + contents.err) ? "private and empty" : "private; contents not checked";
  }
  const names = (JSON.parse(contents.out) as { name: string }[]).map((f) => f.name);
  const extra = names.filter((n) => !/^(README(\.md)?|LICENSE|\.gitignore|\.gitattributes)$/i.test(n));
  if (extra.length > 0) fail(`${repo} already holds ${extra.slice(0, 5).join(", ")}. A new instance starts empty: create a new repo.`);
  return "private, no memory files";
}

function table(mine: LocalConfig, others: LocalConfig[]): string {
  const columns = [mine, ...others];
  const rows: [string, (c: LocalConfig) => string | undefined][] = [
    ["config", (c) => c.file],
    ["Worker", (c) => c.worker],
    ["URL", (c) => c.url],
    ["memory repo", (c) => c.repo],
    ["OAuth client id", (c) => c.clientId],
    ["KV ids", (c) => c.kv.join(" ")],
    ["D1 database", (c) => c.d1.join(" ")],
    ["Vectorize index", (c) => c.vectorize.join(" ")],
  ];
  return rows.map(([label, get]) => `${label}\n${columns.map((c) => `    ${c.file.padEnd(24)} ${get(c) || "(none recorded)"}`).join("\n")}`).join("\n");
}

async function main(): Promise<void> {
  const { values: a } = parseArgs({
    options: {
      name: { type: "string" },
      "github-id": { type: "string" },
      "memory-repo": { type: "string" },
      "client-id": { type: "string" },
      "main-repo": { type: "string" },
      "main-url": { type: "string" },
      "allow-app": { type: "string", multiple: true },
      "allow-host": { type: "string", multiple: true },
      "remove-host": { type: "string", multiple: true },
      hybrid: { type: "boolean" },
      "no-hybrid": { type: "boolean" },
      runs: { type: "boolean" },
      "no-runs": { type: "boolean" },
      "reset-secrets": { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  });
  const name = a.name ?? "";
  if (!/^[a-z0-9]([a-z0-9-]{0,24}[a-z0-9])?$/.test(name) || RESERVED.has(name)) {
    fail("--name must be a short new name of lowercase letters, digits and hyphens, for example newjob");
  }
  const file = `wrangler.${name}.toml`;
  const worker = `${MAIN_WORKER}-${name}`;
  const connector = `commonplace-${name}`;
  const cfg = new ConfigFile(ROOT, file);
  // Only this instance's own earlier run may supply a default: never the template, which may hold the main one's.
  const saved = (key: string): string | undefined => (cfg.existed ? cfg.var(key) : undefined);
  const note = (key: string): string | undefined => (cfg.existed ? getNote(cfg.text, key) : undefined);
  const ids = a["github-id"] ?? saved("ALLOWED_GITHUB_IDS") ?? "";
  const repo = a["memory-repo"] ?? saved("MEMORY_REPO") ?? "";
  if (!checks.githubIds(ids)) fail("--github-id must be a numeric GitHub id (see https://api.github.com/users/<login>)");
  if (!checks.repo(repo)) fail("--memory-repo must look like owner/name");
  if (a["client-id"] && !checks.clientId(a["client-id"])) fail("--client-id does not look like a GitHub OAuth app client id");
  if (a["main-repo"] && !checks.repo(a["main-repo"])) fail("--main-repo must look like owner/name");
  if (a["main-url"] && !checks.url(a["main-url"])) fail("--main-url must be https://<host> with no path");

  const others = localConfigs(ROOT).filter((c) => c.file !== file && (c.repo || c.url || c.kv.length > 0));
  if (a["main-repo"] || a["main-url"]) {
    others.push({ file: "main (from flags)", worker: MAIN_WORKER, repo: a["main-repo"], url: a["main-url"], kv: [], d1: [], d1Names: [], vectorize: [] });
  }
  if (!others.some((c) => (c.file === "wrangler.local.toml" || c.file === "wrangler.toml" || c.file.startsWith("main")) && c.repo)) {
    fail("cannot prove separation: there is no wrangler.local.toml for the main instance. Pass --main-repo <owner/name> and --main-url <url>.");
  }

  const plan: Plan = { kvTitle: `${worker}-oauth`, indexKvTitle: `${worker}-index`, d1Name: `${worker}-runs`, vectorizeName: `${worker}-memory` };
  let started = cfg.existed;
  const mine = (): LocalConfig => describeConfig(file, started ? cfg.text : "");
  const wanted: Wanted = { worker, repo, clientId: a["client-id"], plan };
  const refuse = (found: string[]): void => {
    if (found.length > 0) fail(`refusing, the instances would not be separate:\n  ${found.join("\n  ")}`);
  };
  refuse(clashes(wanted, mine(), others));
  const wants = (on: boolean | undefined, off: boolean | undefined, key: string): boolean => !off && (on === true || note(key) !== "yes");
  const hybrid = wants(a.hybrid, a["no-hybrid"], "without_hybrid");
  const runs = wants(a.runs, a["no-runs"], "without_runs");
  const hosts = redirectHosts(saved("ALLOWED_REDIRECT_HOSTS"), a["allow-app"] ?? [], a["allow-host"] ?? [], a["remove-host"] ?? []);

  if (a["dry-run"]) {
    console.log(`Plan for the instance "${name}" (dry run: nothing is created, changed or sent)
  config file      ${file}
  Worker           ${worker}
  KV namespaces    ${plan.kvTitle}${hybrid ? `, ${plan.indexKvTitle}` : ""}
  D1 database      ${runs ? plan.d1Name : "(none)"}
  Vectorize index  ${hybrid ? plan.vectorizeName : "(none)"}
  memory repo      ${repo} (create it new, private and empty)
  storage token    a new fine-grained token for ${repo} only
  GitHub OAuth app a new one; callback <new Worker URL>/callback
  redirect hosts   ${hosts}
  connector name   ${connector}
Checked against: ${others.map((c) => c.file).join(", ")}`);
    return;
  }

  console.log(`== Memory repo: ${repoState(repo, same(note("memory_in_use"), repo))}`);
  const w = new Wrangler(ROOT);
  w.signIn();

  // Nothing that already exists on the account may be adopted, unless this instance's own config names it.
  const taken: string[] = [];
  const own = mine();
  if (!own.url && note("deploy_started") !== worker && w.run(["deployments", "list", "--name", worker]).status === 0) taken.push(`a Worker called ${worker}`);
  const titles = w.kvTitles();
  if (!cfg.binding("kv_namespaces", "OAUTH_KV", "id") && titles.includes(plan.kvTitle)) taken.push(`KV namespace ${plan.kvTitle}`);
  if (hybrid && !cfg.binding("kv_namespaces", "INDEX_KV", "id") && titles.includes(plan.indexKvTitle)) taken.push(`KV namespace ${plan.indexKvTitle}`);
  if (runs && !cfg.binding("d1_databases", "RUNS_DB", "database_id") && w.d1Databases().some((d) => d.name === plan.d1Name)) taken.push(`D1 database ${plan.d1Name}`);
  if (hybrid && !cfg.binding("vectorize", "VECTORIZE", "index_name") && w.vectorizeIndexes().includes(plan.vectorizeName)) taken.push(`Vectorize index ${plan.vectorizeName}`);
  if (taken.length > 0) fail(`refusing to reuse what already exists (a new instance starts empty). Choose another --name, or delete: ${taken.join(", ")}`);

  if (!cfg.existed) {
    // The template may have been filled in for the main instance: nothing of it may carry over.
    cfg.update(() => freshTemplate(cfg.text));
    started = true;
  }
  cfg.note("instance", name);
  cfg.note("without_hybrid", hybrid ? "no" : "yes");
  cfg.note("without_runs", runs ? "no" : "yes");
  cfg.setName(worker);
  cfg.setVar("ALLOWED_GITHUB_IDS", ids);
  cfg.setVar("MEMORY_REPO", repo);
  cfg.setVar("ALLOWED_REDIRECT_HOSTS", hosts);
  provision(w, cfg, plan, { runs, hybrid, reuseD1: false });
  refuse(clashes(wanted, mine(), others));

  // From here a Worker of this name is ours, even if the deploy fails after the upload and we never learn its URL.
  cfg.note("deploy_started", worker);
  const url = resolveUrl(w, cfg, undefined);
  refuse(clashes({ ...wanted, url }, mine(), others));
  console.log(`Worker URL: ${url}`);
  console.log("== Deploying");
  w.deploy(file);

  let clientId = a["client-id"] ?? own.clientId;
  if (!clientId) {
    console.log(`Create a NEW GitHub OAuth app (GitHub > Settings > Developer settings > OAuth Apps) with the callback ${url}/callback`);
    clientId = await ask("Its client ID: ");
    if (!checks.clientId(clientId)) fail("that does not look like a client ID. Run the same command again.");
    refuse(clashes({ ...wanted, url, clientId }, mine(), others));
  }
  console.log(`For MEMORY_GITHUB_TOKEN create a new fine-grained token with access to ${repo} only (Contents read and write).`);
  secrets(w, cfg, url, clientId, a["reset-secrets"] === true);
  // The Worker can write to the repo from now on, so a later run must not expect it to be empty.
  cfg.note("memory_in_use", repo);
  checkLive(w, cfg, url);

  console.log(`\n== Separation: each resource side by side\n${table(mine(), others)}`);
  console.log(`
Not checked by this script: which repositories the new storage token can read, and which GitHub OAuth apps or
client ids the other instances use when their config does not record one. Check the token on GitHub.

Connector name: ${connector}
Allow another app later: node scripts/new-instance.ts --name ${name} --allow-app chatgpt   (setup.sh changes the main instance only)
Connect:  node scripts/connect.ts --url ${url}/mcp --name ${connector}
Redeploy: ${w.text} deploy -c ${file}
Do not connect this instance and another one in the same app profile: one agent could copy facts between them.`);
}

/** The template with every id and value of another instance taken out. */
function freshTemplate(text: string): string {
  return text
    .replace(/^# commonplace: .*\n/gm, "")
    .replace(/^(\s*(?:id|database_id))\s*=\s*"[^"<]*"/gm, '$1 = "<id>"')
    .replace(/^(\s*database_name)\s*=\s*"[^"<]*"/gm, '$1 = "<name>"')
    .replace(/^(MCP_RESOURCE)\s*=.*$/m, '$1 = "https://<worker>/mcp"')
    .replace(/^(COMMIT_AUTHOR_(?:NAME|EMAIL))\s*=/gm, "# $1 =")
    .replace(/^(ALLOWED_REDIRECT_HOSTS)\s*=.*$/m, '$1 = "claude.ai,localhost,127.0.0.1"')
    .replace(/^\[\[vectorize\]\]\nbinding = "VECTORIZE"\nindex_name = "[^"]*"\n/m, "");
}

await cli("new-instance", main);
