# Setup

About 10 minutes. You need a GitHub account, a Cloudflare account (the free plan covers requests and KV; see the README's [Limits](../README.md#limits) for CPU) and Node 22.18 or later.

**Fast path:** once you have the private repo, the storage token (step 2), your numeric id (step 3) and, optionally, a GitHub OAuth app (step 8), one command does the rest. It signs in to Cloudflare in the browser (no Cloudflare API token), writes `wrangler.local.toml`, creates the KV namespace and the D1 database for live run state (`RUNS_DB`), deploys and has Wrangler ask for the secrets with hidden input:

```sh
scripts/setup.sh --github-id <numeric id> --memory-repo <owner/name> [--client-id <OAuth client id>]
```

| Extra option | What it does |
|---|---|
| `--allow-app chatgpt` | Lets ChatGPT sign in (adds `chatgpt.com` to the redirect hosts). Read [the risk](clients.md#redirect-hosts) first. |
| `--allow-host <host>`, `--remove-host <host>` | Adds or removes any other redirect host. |
| `--hybrid` | Also sets up hybrid search: Workers AI, a Vectorize index and the `INDEX_KV` namespace. |
| `--no-runs` | Skips the D1 database. The run tools then answer `NOT_CONFIGURED`; everything else works. |
| `--kv-id`, `--url` | Use an existing `OAUTH_KV` namespace, or a custom domain. |
| `--reset-secrets` | Asks for the secrets again. |

It is safe to run again. It keeps `wrangler.local.toml` and your edits to it, creates only what the file does not name yet, asks only for secrets that are not set, and needs no options once the file holds your id and repo. If it reports that an `OAUTH_KV` namespace already exists on your account, pass its id with `--kv-id` only if it really is this server's: another project's namespace would mix two sets of sign-ins.

The script has been tested with a fake `wrangler`, not against a real Cloudflare account.

For a second, separate memory (a new job, say), see [second-instance.md](second-instance.md).

The steps below are the same thing by hand.

Throughout, `<worker>` means your Worker's host, for example `mcp-commonplace.your-subdomain.workers.dev`.

## 1. Create the private memory repo

Create a new **private** repository on GitHub, for example `memory`, with a `main` branch (add a README when you create it, so the branch exists). To start from the example layout, copy the contents of [`examples/memory-repo`](../examples/memory-repo) into it, or import an existing Claude export later (see the [README](../README.md#importer-and-grok-brief)).

## 2. Create the storage token

GitHub > your profile picture > **Settings** > **Developer settings** > **Personal access tokens** > **Fine-grained tokens** > **Generate new token**.

- Resource owner: the account that owns the memory repo.
- Expiration: a date you are happy to rotate by.
- Repository access: **Only select repositories**, then pick only the memory repo.
- Permissions, repository: **Contents: Read and write**. GitHub adds **Metadata: Read-only** automatically.
- Click **Generate token** and copy it. You store it as `MEMORY_GITHUB_TOKEN` in step 9.

## 3. Find your numeric GitHub id

Logins can be renamed and re-registered, so the allowlist uses the numeric id.

```sh
curl -s https://api.github.com/users/<your-login>
```

Read the `"id"` field. This goes into `ALLOWED_GITHUB_IDS` (comma-separated if more than one person).

## 4. Install and sign in to Cloudflare

```sh
git clone https://github.com/boscofoulsham/mcp-commonplace.git
cd mcp-commonplace
npm ci
npx wrangler login
```

## 5. Create the KV namespace

```sh
npx wrangler kv namespace create OAUTH_KV
```

Copy the `id` it prints. The binding must be named `OAUTH_KV`. If Wrangler offers to add the binding to your config file for you, decline: the template already has an `OAUTH_KV` binding, and you paste the id into it in the next step.

Then the D1 database for live run state (the Worker creates its own tables on first use):

```sh
npx wrangler d1 create mcp-commonplace-runs
```

Keep the `database_id` it prints. For hybrid search, follow the comments at the end of `wrangler.toml`.

## 6. Create your local config

```sh
cp wrangler.toml wrangler.local.toml
```

`wrangler.local.toml` is gitignored. Edit it and fill in:

| Setting | Value |
|---|---|
| `[[kv_namespaces]] id` | the KV namespace id from step 5 |
| `[[d1_databases]]` | `binding = "RUNS_DB"`, `database_name = "mcp-commonplace-runs"` and the `database_id` from step 5 (add the block if the template has none) |
| `ALLOWED_GITHUB_IDS` | your numeric id from step 3 |
| `MEMORY_REPO` | `owner/name` of the private memory repo |
| `MEMORY_BRANCH` | `main` unless you use another branch |
| `MCP_RESOURCE` | leave the placeholder for now; you set it in step 7 |
| `ALLOWED_REDIRECT_HOSTS` | keep `claude.ai,localhost,127.0.0.1` unless another app needs one more; see [clients.md](clients.md#redirect-hosts) |
| `COMMIT_AUTHOR_NAME`, `COMMIT_AUTHOR_EMAIL` | optional, set both or neither |

The Worker refuses to serve while any value still contains a `<placeholder>`, and it never reports the value, only the setting name.

## 7. Deploy once to learn the URL

```sh
npx wrangler deploy -c wrangler.local.toml
```

Wrangler prints the URL, for example `https://mcp-commonplace.your-subdomain.workers.dev`. The Worker answers with a "not configured" error until you finish. Now set `MCP_RESOURCE` in `wrangler.local.toml` to that URL with `/mcp` on the end, in canonical form (lowercase, https, no trailing slash):

```toml
MCP_RESOURCE = "https://mcp-commonplace.your-subdomain.workers.dev/mcp"
```

## 8. Create the GitHub OAuth app

GitHub > your profile picture > **Settings** > **Developer settings** > **OAuth Apps** > **New OAuth App** (the button reads **Register a new application** if you have none yet).

- Application name: anything, for example `mcp-commonplace`.
- Homepage URL: `https://<worker>`
- Authorization callback URL: `https://<worker>/callback`
- Leave **Enable Device Flow** unticked, then click **Register application**.

An OAuth app has exactly one callback URL, so if you later move to a custom domain, update it. On the app's page, copy the **Client ID**, click **Generate a new client secret** and copy the secret. You need both in the next step.

## 9. Set the secrets

Each command prompts for the value, so nothing lands in your shell history.

```sh
npx wrangler secret put GITHUB_CLIENT_ID -c wrangler.local.toml
npx wrangler secret put GITHUB_CLIENT_SECRET -c wrangler.local.toml
npx wrangler secret put MEMORY_GITHUB_TOKEN -c wrangler.local.toml
```

## 10. Deploy again

```sh
npx wrangler deploy -c wrangler.local.toml
```

## 11. Verify

```sh
curl -i https://<worker>/mcp
```

Expect `HTTP/2 401` with a `WWW-Authenticate: Bearer resource_metadata=...` header. A `500` with `server_not_configured` means a var or secret is missing; run `npx wrangler tail -c wrangler.local.toml` and read the problem names (never values) in the log.

```sh
curl https://<worker>/.well-known/oauth-authorization-server
```

Expect JSON listing `authorization_endpoint`, `token_endpoint`, `registration_endpoint` and `code_challenge_methods_supported` containing `S256`.

Then connect a client: [clients.md](clients.md).

## 12. Optional: rate-limit client registration

Client registration at `/oauth/register` is open, as MCP clients require, and each registration uses one of the free plan's 1,000 KV writes a day. If you serve the Worker from your own domain on Cloudflare, add a rate-limiting rule for that path (Security > WAF > Rate limiting rules; the free plan includes one rule), for example 5 requests per 10 seconds per IP. Rules like this apply to zones you own, not to `workers.dev` addresses, so on `workers.dev` the risk is accepted and listed in [SECURITY.md](../SECURITY.md).

## Rotating and removing

- **Rotate the storage token:** create a new one, run `npx wrangler secret put MEMORY_GITHUB_TOKEN -c wrangler.local.toml`, delete the old token on GitHub.
- **Revoke someone:** remove their id from `ALLOWED_GITHUB_IDS` and deploy. Existing tokens stop working on their next request.
- **Remove everything:** `npx wrangler delete -c wrangler.local.toml`, delete the KV namespaces, the D1 database and any Vectorize index, and delete the GitHub OAuth app and token.

## Local development

For a local Worker, create `.dev.vars` (gitignored) next to `wrangler.local.toml` with the three secrets and `MCP_RESOURCE=http://localhost:8787/mcp` (values in `.dev.vars` override `[vars]` during `wrangler dev`), then run:

```sh
npx wrangler dev -c wrangler.local.toml
```

Plain HTTP is accepted only on `localhost` and `127.0.0.1`. Because an OAuth app has one callback URL, use a second GitHub OAuth app with the callback `http://localhost:8787/callback` for local sign-in.
