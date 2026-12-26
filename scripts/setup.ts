// The main instance: run through scripts/setup.sh. Safe to run again: it keeps wrangler.local.toml (and your
// edits to it), creates only what is missing and asks only for secrets that are not set.
import { parseArgs } from "node:util";
import {
  APP_HOSTS, ask, checkLive, checks, cli, ConfigFile, fail, MAIN_WORKER, provision, redirectHosts, resolveUrl, ROOT, secrets, Wrangler,
} from "./instance-lib.ts";

const CFG = "wrangler.local.toml";

async function main(): Promise<void> {
  const { values: a } = parseArgs({
    options: {
      "github-id": { type: "string" },
      "memory-repo": { type: "string" },
      "client-id": { type: "string" },
      "kv-id": { type: "string" },
      url: { type: "string" },
      "allow-app": { type: "string", multiple: true },
      "allow-host": { type: "string", multiple: true },
      "remove-host": { type: "string", multiple: true },
      hybrid: { type: "boolean" },
      "no-runs": { type: "boolean" },
      "reset-secrets": { type: "boolean" },
    },
  });
  const cfg = new ConfigFile(ROOT, CFG);
  const ids = a["github-id"] ?? cfg.var("ALLOWED_GITHUB_IDS")?.replace(/\s/g, "") ?? "";
  const repo = a["memory-repo"] ?? cfg.var("MEMORY_REPO") ?? "";
  if (!checks.githubIds(ids)) fail("--github-id must be your numeric GitHub id (see https://api.github.com/users/<login>)");
  if (!checks.repo(repo)) fail("--memory-repo must look like owner/name");
  if (a["kv-id"] && !checks.kvId(a["kv-id"])) fail("--kv-id must be a 32-character hex id");
  if (a.url && !checks.url(a.url)) fail("--url must be https://<host> with no path");
  if (a["client-id"] && !checks.clientId(a["client-id"])) fail("--client-id does not look like a GitHub OAuth app client id");

  const apps = [...(a["allow-app"] ?? [])];
  if (!cfg.existed && !a["allow-app"] && !a["allow-host"] && process.stdin.isTTY) {
    for (const [app, host] of Object.entries(APP_HOSTS)) {
      const yes = await ask(`Let ${app} sign in? This allows ${host} to receive sign-in codes (docs/clients.md) [y/N] `);
      if (/^y(es)?$/i.test(yes)) apps.push(app);
    }
  }
  const hosts = redirectHosts(cfg.var("ALLOWED_REDIRECT_HOSTS"), apps, a["allow-host"] ?? [], a["remove-host"] ?? []);

  const w = new Wrangler(ROOT);
  w.signIn();
  cfg.setVar("ALLOWED_GITHUB_IDS", ids);
  cfg.setVar("MEMORY_REPO", repo);
  cfg.setVar("ALLOWED_REDIRECT_HOSTS", hosts);
  const worker = MAIN_WORKER;
  provision(
    w,
    cfg,
    { kvTitle: "OAUTH_KV", indexKvTitle: "INDEX_KV", d1Name: `${worker}-runs`, vectorizeName: `${worker}-memory` },
    { kvId: a["kv-id"], runs: !a["no-runs"], hybrid: a.hybrid === true, reuseD1: true },
  );
  const url = resolveUrl(w, cfg, a.url);
  console.log(`Worker URL: ${url}`);
  console.log(`Redirect hosts: ${hosts}`);
  console.log("== Deploying");
  w.deploy(cfg.name);
  secrets(w, cfg, url, a["client-id"], a["reset-secrets"] === true);
  checkLive(w, cfg, url);
  console.log(`Connector URL for every client: ${url}/mcp`);
  console.log(`Next: node scripts/connect.ts --url ${url}/mcp`);
}

await cli("setup", main);
