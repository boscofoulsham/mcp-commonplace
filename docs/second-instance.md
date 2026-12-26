# A second, separate instance

For a new job, a client, or anything whose memory must never mix with your main one. The second instance has its own Worker, KV namespaces, D1 database, Vectorize index, GitHub OAuth app, private memory repo, storage token, config file and connector name. It starts empty. Nothing is copied from the first.

## Before you run it

1. Create a new **private** GitHub repo with a `main` branch holding only a README. For work, think about whose account should own it.
2. Choose a short name, for example `newjob`.
3. Have your numeric GitHub id for the account that will sign in (it may differ from your main one).

## Run it

```sh
node scripts/new-instance.ts --name newjob --github-id <numeric id> --memory-repo <owner/new-repo> --dry-run
node scripts/new-instance.ts --name newjob --github-id <numeric id> --memory-repo <owner/new-repo>
```

The dry run prints the plan and calls nothing. The real run signs in to Cloudflare in the browser if needed (no API token), creates the resources, writes `wrangler.newjob.toml` (gitignored), deploys, asks you for the **new** OAuth app's client ID once the URL is known, then has Wrangler ask for the client secret and the new fine-grained token (that repo only, Contents read and write).

Options: `--client-id`, `--allow-app chatgpt`, `--allow-host <host>`, `--remove-host <host>`, `--no-hybrid`, `--no-runs`, `--reset-secrets`. If there is no `wrangler.local.toml` for your main instance on this machine, pass `--main-repo <owner/name>` and `--main-url https://<host>` so it has something to compare with.

A run that stops half way can be started again with the same command, also when the first deploy uploaded the Worker and then failed. The one exception is being stopped in the moment between creating a resource and saving its id: the next run then refuses that resource and names it, so you can delete it.

## Change it later

```sh
node scripts/new-instance.ts --name newjob --allow-app chatgpt     # let another app sign in
node scripts/new-instance.ts --name newjob --reset-secrets         # rotate the storage token and OAuth secret
```

Use this script, not `setup.sh`, which only changes the main instance. The id, repo and client id come from `wrangler.newjob.toml` (give `--main-repo` and `--main-url` again if you needed them). Once the secrets are set the repo is no longer expected to be empty, but it must still be private, and a different `--memory-repo` is checked like a new one. What you left out with `--no-hybrid` or `--no-runs` stays out until you pass `--hybrid` or `--runs`.

## What it refuses

- A Worker name, URL, memory repo, KV id, D1 database, Vectorize index or recorded OAuth client id that any other local config or the main instance uses.
- A Worker, KV namespace, D1 database or Vectorize index that already exists on the account under the new names.
- A memory repo that is public or, before the instance is first in use, already holds files beyond a README, licence or Git settings. This needs the `gh` CLI signed in; without it the script says "not checked".

It ends with each resource listed side by side.

## What it cannot check

- Which repos the new token can read. Make sure it is the new repo only.
- Instances whose config is not on this machine, beyond what `--main-repo` and `--main-url` tell it.
- The main OAuth client id, if `setup.sh` never saw it (when you type it at Wrangler's prompt it is not recorded). GitHub allows one callback URL per OAuth app, so a shared app would fail to sign in anyway.
- Both Workers run in the same Cloudflare account unless you sign Wrangler into a different one, so whoever controls that account controls both. For an employer's data, check whether it may sit in your account at all.

## Connect it

```sh
node scripts/connect.ts --url https://mcp-commonplace-newjob.<subdomain>.workers.dev/mcp --name commonplace-newjob
```

Use a separate app account or profile where you can. An agent connected to both memories can read from one and write to the other: the servers are separate, the agent is not.

## Looking after it

- Update it: after `git pull` and `npm ci`, run `node scripts/new-instance.ts --name newjob` again. It keeps your settings, adds the memory object to `wrangler.newjob.toml` if missing, and deploys. It does not add the nightly tidy's schedule: if the file has no `[triggers]` block, copy it from `wrangler.toml`. `npx wrangler deploy -c wrangler.newjob.toml` alone keeps an old file as it is: without the memory object blocks there is no `memory_brief` (the deploy prints a warning if the file has a `[build]` block). Automatic deploys set up for the main instance do not cover it.
- Remove it: `npx wrangler delete -c wrangler.newjob.toml`, then delete its KV namespaces, D1 database, Vectorize index, OAuth app, token and repo, and run `node scripts/connect.ts --remove --name commonplace-newjob`.

## Tested

With a fake `wrangler`, `gh` and `curl` in a temporary folder (`tests/setup-instance.test.ts`). The Wrangler calls it makes (list, create, deploy) were also run once with the real Wrangler 4.171.0 against a mock Cloudflare API on the same machine, with a proxy set. It has not been run against a real Cloudflare or GitHub account.
