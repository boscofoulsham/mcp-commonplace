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

**To update later**, run `git pull`, `npm ci` and `scripts/setup.sh` again (with `--no-runs` if you left the run database out). That also adds what newer code needs to `wrangler.local.toml`, such as the memory object that `memory_brief` depends on, the run database and the nightly schedule (`[triggers]`). If you set the server up by hand, copy new blocks from `wrangler.toml` yourself: for the memory object these are `[[durable_objects.bindings]]` and `[[migrations]]`, for the nightly schedule `[triggers]`. A deploy of a file without them works, but offers no `memory_brief`. It prints a warning if the file has the `[build]` block, which files made before 26 December 2026 lack. Once they are deployed, going back to code from before them takes [an extra step](deploy.md#the-deploy-that-creates-the-memory-object). If deploys run on every merge, there is nothing to do here: see [deploy.md](deploy.md).

The script has only been run against a fake `wrangler`, not a real Cloudflare account.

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
| `MEMORY_BRANCH` | `main` unless you use another branch. If the branch does not exist, every tool says so; only a repository without any commit counts as an empty memory |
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

## 12. Optional: rate limiting

Client registration at `/oauth/register` is open, as MCP clients require, and each registration uses one of the free plan's 1,000 KV writes a day. The sign-in and token endpoints can be reached without a token too.

The Worker has built-in rate limiting with Cloudflare's [Workers Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/). It works on `workers.dev` addresses as well as on your own domain, and nothing needs creating first. Uncomment the `[[ratelimits]]` blocks at the end of `wrangler.local.toml` and deploy again:

| Binding | Applies to | Key | Example |
|---|---|---|---|
| `AUTH_RATE_LIMITER` | `/authorize`, `/callback`, `/oauth/token`, `/oauth/register` | client IP (an IPv6 address by its /64) | 20 requests per 60 seconds |
| `MCP_RATE_LIMITER` | `/mcp`, after the token and allowlist checks | GitHub user id | 300 requests per 60 seconds |

Each binding is optional; without it that check does not run and the Worker behaves as before. `namespace_id` is any positive integer, written as a string, that no other rate limiter in your account uses. `period` must be 10 or 60 seconds. Over the limit the Worker answers 429 with `Retry-After: 60` and a short message that says nothing about the caller; browsers get a page, OAuth and MCP clients get JSON. One sign-in takes about five requests on the auth endpoints, so keep `AUTH_RATE_LIMITER` well above that.

Limits:

- Cloudflare counts separately in each of its locations and the counts are eventually consistent, so a limit is approximate. It slows a flood from one address; it is not a quota.
- The longest window is 60 seconds, so no limit here caps a day. One address at 20 registrations a minute could still use up the 1,000 KV writes in under an hour, and many addresses together are not limited at all. Rate limiting makes the attack slower and costlier; it does not rule it out.
- If the binding itself fails, the request is allowed, so a limiter outage cannot lock you out.

If you serve the Worker from your own domain on Cloudflare, you can add a WAF rate-limiting rule instead or as well (Security > WAF > Rate limiting rules; the free plan includes one rule), for example 5 requests per 10 seconds per IP on `/oauth/register`. Such rules apply to zones you own, not to `workers.dev` addresses.

## 13. Optional: file storage (R2)

Saved documents (`memory_save_document`) need nothing extra: they live in the memory repo. Storing the actual bytes of PDFs, images and Office files needs an R2 bucket and a signing key. Without both, the five file tools answer `NOT_CONFIGURED` and everything else works as before. R2 has its own free allowance and prices; check Cloudflare's R2 pricing page before you rely on it.

1. Create a private bucket (any name; this one matches the template):

   ```sh
   npx wrangler r2 bucket create mcp-commonplace-files
   ```

   Use a bucket of its own for each deployment. Leave public access off: do not turn on the `r2.dev` URL or attach a custom domain to the bucket. The Worker is the only way in.

2. In `wrangler.local.toml`, uncomment the `[[r2_buckets]]` block at the end. The binding must be named `FILES`; `bucket_name` is the name from step 1.

3. Set the key that signs upload and download URLs. It must be at least 32 characters; a random one is best:

   ```sh
   openssl rand -base64 48 | npx wrangler secret put FILE_URL_SECRET -c wrangler.local.toml
   ```

   For `wrangler dev`, add `FILE_URL_SECRET=<another random value>` to `.dev.vars`.

4. Deploy: `npx wrangler deploy -c wrangler.local.toml`.

5. Check it: ask an agent to store a small PDF ("store this file in commonplace"). It calls `memory_request_upload`, runs the `curl` PUT it is given, then `memory_complete_upload`; `memory_list` then shows the file with type `file`. `curl -i -X PUT https://<worker>/files/upload/x` should answer `404` with `"error":"refused"` and "not a valid file URL" (storage is on and the URL is malformed). `"error":"not_found"` with "File storage is not set up" means the binding or the secret is missing.

To check the code first without a Cloudflare account, run `node scripts/files-check/run.ts`: it starts the real Worker in local workerd with Cloudflare's R2 simulation and exercises uploads, downloads, refusals, deletion, clean-up and documents, with storage on and off. It does not reach Cloudflare's hosted R2 or GitHub; step 5 is what proves those.

Rotating `FILE_URL_SECRET` invalidates every upload and download URL already handed out (they last 15 and 10 minutes); stored files are not affected. Removing someone from `ALLOWED_GITHUB_IDS` also stops their URLs working at once.

## Rotating and removing

- **Rotate the storage token:** create a new one, run `npx wrangler secret put MEMORY_GITHUB_TOKEN -c wrangler.local.toml`, delete the old token on GitHub.
- **Revoke someone:** remove their id from `ALLOWED_GITHUB_IDS` and deploy. Existing tokens stop working on their next request.
- **Rotate the file URL key:** `openssl rand -base64 48 | npx wrangler secret put FILE_URL_SECRET -c wrangler.local.toml`. URLs already issued stop working; nothing stored changes.
- **Remove everything:** `npx wrangler delete -c wrangler.local.toml`, delete the KV namespaces, the D1 database, any Vectorize index and the R2 bucket if you made one (`npx wrangler r2 bucket delete <name>`, after emptying it), and delete the GitHub OAuth app and token.

## Local development

For a local Worker, create `.dev.vars` (gitignored) next to `wrangler.local.toml` with the three secrets and `MCP_RESOURCE=http://localhost:8787/mcp` (values in `.dev.vars` override `[vars]` during `wrangler dev`), then run:

```sh
npx wrangler dev -c wrangler.local.toml
```

Plain HTTP is accepted only on `localhost` and `127.0.0.1`. Because an OAuth app has one callback URL, use a second GitHub OAuth app with the callback `http://localhost:8787/callback` for local sign-in.
