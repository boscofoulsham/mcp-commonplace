# mcp-commonplace

One shared memory for all the AI apps you use. What one app learns about you, the others know too.

[![CI](https://github.com/boscofoulsham/mcp-commonplace/actions/workflows/ci.yml/badge.svg)](https://github.com/boscofoulsham/mcp-commonplace/actions/workflows/ci.yml)
[![benchmark](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/boscofoulsham/mcp-commonplace/badges/score.json)](bench/results/latest.md)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

If you use several AI apps or accounts, each forgets what the others learned. Connect them all to this server and they read and write one memory: plain markdown files in a private GitHub repo that you own. (A commonplace book is the old habit of keeping one notebook of everything worth remembering.)

- **Start a task without repeating yourself.** One call returns your rules, preferences, the facts for the task and open work, each with its source.
- **Keep it current.** An app can save what it learned at the end of a session. A changed fact closes the old line and keeps it as history.
- **Stay in control.** Every change to memory is a commit you can read, diff and revert.
- **Share more than facts.** Long documents, and with extra storage PDFs and images, can be read back from any connected app.
- **See work in progress.** Agents can record live runs: what is running, what is done, what is waiting for you.

It is an MCP server, so the tools work from any app that can add a remote MCP server and sign in with OAuth. It runs on Cloudflare Workers, signed in with GitHub. Built by Bosco Foulsham, December 2026.

## Quick start

You run your own copy: your own server and your own private memory.

**You need:** a GitHub account, a free [Cloudflare account](https://dash.cloudflare.com/sign-up), [Node 22.18 or later](https://nodejs.org) (check with `node -v`), a terminal on macOS or Linux (on Windows, use WSL or the [manual steps](docs/setup.md)), and an AI app that supports remote MCP servers.

### 1. Make a private repo for your memory

On GitHub, click **+** > **New repository**. Name it `memory`, choose **Private**, tick **Add a README file**, then click **Create repository**.

### 2. Make a token that can only touch that repo

GitHub > your profile picture > **Settings** > **Developer settings** > **Personal access tokens** > **Fine-grained tokens** > **Generate new token**.

- **Repository access:** Only select repositories, then pick `memory`.
- **Permissions:** Repository permissions > **Contents: Read and write**.
- Click **Generate token** and copy it somewhere safe. You paste it in step 4.

### 3. Get the code and run the setup script

```sh
git clone https://github.com/boscofoulsham/mcp-commonplace.git
cd mcp-commonplace

# Your numeric GitHub id (the number on the "id" line, not your username)
curl -s https://api.github.com/users/YOUR-GITHUB-USERNAME | grep '"id"'

scripts/setup.sh --github-id YOUR-NUMERIC-ID --memory-repo YOUR-GITHUB-USERNAME/memory
```

Add `--hybrid` for search by meaning as well as by keyword (Workers AI, Vectorize and a second KV namespace, within Cloudflare's free allowances for a personal memory). Without it, search matches keywords only.

The first run may ask whether to let ChatGPT sign in (see [the risk](docs/clients.md#redirect-hosts)). A browser tab opens to sign in to Cloudflare: approve it. The script then installs, deploys and prints your server address, for example `Worker URL: https://mcp-commonplace.your-name.workers.dev`. Keep the terminal open: it waits for you in the next step.

### 4. Create the GitHub sign-in app, then paste three values

When the terminal asks for `GITHUB_CLIENT_ID`, go to GitHub > **Settings** > **Developer settings** > **OAuth Apps** > **New OAuth App**:

- **Application name:** `mcp-commonplace`
- **Homepage URL:** your Worker URL from step 3
- **Authorization callback URL:** your Worker URL with `/callback` on the end
- Click **Register application**.

Back in the terminal, paste each value when asked (they stay hidden as you type):

1. `GITHUB_CLIENT_ID`: the **Client ID** on the app's page.
2. `GITHUB_CLIENT_SECRET`: click **Generate a new client secret** and copy it.
3. `MEMORY_GITHUB_TOKEN`: the token from step 2.

It finishes with `OK: ... answers 401` and your **connector URL** (your Worker URL with `/mcp` on the end). The 401 is correct: it means the server wants you to sign in.

### 5. Connect your apps

```sh
node scripts/connect.ts --url https://<worker>/mcp           # prints the step for each app
node scripts/connect.ts --url https://<worker>/mcp --write   # sets up command line apps found here
```

It covers Claude, Claude Code, ChatGPT, Codex, the Gemini app and CLI, and Grok. `--write` edits Claude Code, Codex and Gemini CLI, and adds a short standing instruction. For other apps, paste the [standing instruction](docs/clients.md#suggested-standing-instruction) yourself. Some hosts must be allowed first. Read [docs/clients.md](docs/clients.md), including what is not confirmed for each app.

Each connection signs in separately and gets a label, so every commit says which one wrote it.

### 6. Try it

1. In one app: *"Save to my commonplace memory that my favourite coffee is a flat white."*
2. In another app or a new chat: *"Check my memory: what is my favourite coffee?"*
3. Open your `memory` repo on GitHub. The fact is there, as a commit.

### If something goes wrong

| What you see | Fix |
|---|---|
| `--github-id must be your numeric GitHub id` | Use the number from the `"id"` line in step 3, not your username. |
| GitHub says the redirect URI is not associated with the app | The OAuth app's callback URL must be exactly your Worker URL plus `/callback`. Edit it on GitHub. |
| "This GitHub account is not allowed on this server" | You signed in with a different GitHub account from the id you gave. Sign in as that account, or rerun step 3 with the right id. |
| `Unexpected HTTP 500` at the end of the script | Run `npx wrangler tail -c wrangler.local.toml`, open your connector URL in a browser, and read which setting is missing. |
| An app cannot connect | Check the connector URL ends in `/mcp` and the OAuth client is **Register automatically**. To change auth settings, remove the connector and add it again. |

Every step by hand, plus rotating tokens and removing everything: [docs/setup.md](docs/setup.md).

## How it works

```mermaid
flowchart LR
  C["Your AI apps<br/>(any MCP client)"] -->|"MCP + OAuth 2.1"| W["Worker<br/>sign-in, allowlist"]
  W <--> KV[("KV<br/>OAuth state")]
  W --> O["Memory object<br/>(Durable Object)<br/>tools, search, brief, tidy"]
  O --> REPO[("Your private GitHub repo<br/>markdown + history")]
  O -.-> D1[("D1<br/>live runs")]
  O -.-> V["Workers AI + Vectorize<br/>(optional)"]
  O -.-> R2[("R2<br/>file bytes (optional)")]
```

- **The repo is the memory.** Indexes and caches can be rebuilt from it. Run state (D1) and file bytes (R2) are the two things kept outside it.
- **Heavy work runs in a Durable Object.** Workers Free gives an ordinary request 10 ms of CPU, too little to read and search a whole memory. See [docs/architecture.md](docs/architecture.md#where-the-work-runs).
- **The server calls no chat model.** Judgement is left to the app that calls it. The optional search models only compare text.

### The memory

One fact per line, tagged `[stated]` (you said it), `[inferred]` (an agent concluded it) or `[observed]` (evidence shows it).

```markdown
- [stated] App v2 launches on 29 September 2026. <!-- by:claude-work at:2026-05-12 key:app-v2.launch-date until:2026-10-27 superseded_by:L348c7fec -->
- [stated] App v2 launches on 9 February 2027. <!-- by:claude-work at:2026-10-27 key:app-v2.launch-date supersedes:L9c4fa4de -->
```

Details: [docs/memory-format.md](docs/memory-format.md).

### The tools

| Tools | What they do |
|---|---|
| `memory_brief` | Starts a task: rules, preferences, facts, lessons, open runs and documents to read, within a token budget ([docs/brief.md](docs/brief.md)) |
| `memory_search`, `memory_read`, `memory_list` | Find and read. Search takes `also` (other phrasings), and `as_of` for what was true on a date |
| `memory_append`, `memory_supersede`, `memory_write`, `memory_str_replace`, `memory_delete` | Change one thing. `memory_supersede` closes an old fact and records the new one |
| `memory_save_session`, `memory_undo` | Save many facts in one commit, and reverse it ([docs/session-saving.md](docs/session-saving.md)) |
| `run_start`, `run_update`, `run_finish`, `run_list` | Live state of agent work. Also a read-only HTTP API for dashboards ([docs/runs.md](docs/runs.md)) |
| `memory_save_document`, `memory_read_document`, `memory_delete_document` | Keep long text (a doc export, PDF text, a transcript) |
| `memory_request_upload`, `memory_complete_upload`, `memory_get_file`, `memory_delete_file`, `memory_clean_up_files` | Keep files up to 25 MB. Needs an R2 bucket ([docs/setup.md](docs/setup.md#13-optional-file-storage-r2)) |
| `log_handback`, `log_outcome` | Record what an agent claimed and how it turned out, for [markscheme](https://github.com/boscofoulsham/markscheme) (optional) |

Memory files are also MCP resources (`memory://<path>`), and there are two prompts, `session-brief` and `remember`. Protocol support: [docs/spec-support.md](docs/spec-support.md).

### Search, similar lines and the nightly tidy

- **Search** ranks lines by words (BM25), and by meaning too once the three optional bindings are added. Apps can send `also` phrasings, because notes often use other words than the question.
- **Similar lines are guesses.** Search, append and session saving may point at a line that looks like an older or newer value. The app compares them. Nothing is hidden or closed because of its wording. Two current lines with the same `key:` in one file are different: search shows the older one under the newer.
- **The nightly tidy** runs at 03:17 UTC. It folds exact repeats in one place only, at most 20 a night, in one commit that `memory_undo` can reverse. It only lists similar lines. `TIDY = "off"` stops it. With hybrid search on, the same schedule then brings the vector index up to date.

## Part of a set

Each works alone. Together they are one setup for running agents:

- **mcp-commonplace**: this repo, the memory, and the live list of jobs.
- [markscheme](https://github.com/boscofoulsham/markscheme): checks whether "done" is true.
- [longrun](https://github.com/boscofoulsham/longrun): long jobs that survive being cut off. It can't sign in to mcp-commonplace yet, so for now it keeps its jobs in local files.

## Running it

- **Deploy on every merge:** Cloudflare can build from GitHub and run `npm run deploy:live`, which keeps your live settings and rolls back a bad deploy where Cloudflare allows it ([docs/deploy.md](docs/deploy.md)).
- **A second, separate memory** (for a new job, say): `node scripts/new-instance.ts` ([docs/second-instance.md](docs/second-instance.md)).
- **Updating:** `git pull`, `npm ci`, `scripts/setup.sh`. The script also adds the memory object and the nightly schedule to a config made before v3. From v1, read [docs/upgrade-v2.md](docs/upgrade-v2.md) first.
- **Local mode:** `node src/cli/main.ts stdio --repo owner/name` runs the tools on your machine against the same repo ([docs/clients.md](docs/clients.md#local-stdio-mode-for-claude-code)). It has no live runs or file storage.

## What has not been run live

- The setup scripts (`setup.sh`, `connect.ts`, `new-instance.ts`) have run only against fakes (and, for `new-instance.ts`, a mock Cloudflare API).
- ChatGPT, Codex, Gemini and Grok have not been signed in to from this server.
- Binary uploads are not switched on. They need an R2 bucket, and hosted R2 has not been tried.
- The v3 search numbers below come from the local benchmark, not from Cloudflare.

## Limits

- **The privacy filter is a safety net, not a guarantee.** It refuses common secrets, card and bank numbers, government ids, personal health records and injection markers. On 107 labelled lines it refused no harmless one and caught 82% of those it should refuse.
- **Similar lines are guesses**, wrong in both directions. An old value nobody closed can still come up as current.
- **A brief can miss a log** whose words appear in neither the task nor `also`.
- **Small briefs find fewer facts.** 1,500 tokens finds fewer than the default 2,000 ([docs/brief.md](docs/brief.md#how-good-is-it)).
- **Prompt injection is reduced, not solved.** Memory is labelled as data, but a model may still follow text it reads ([SECURITY.md](SECURITY.md)).

| Limit | Value |
|---|---|
| Workers free plan | 100,000 requests a day, 10 ms CPU per ordinary request, 50 external subrequests and 1,000 calls to Cloudflare's own services per invocation. The memory object has its own, much larger CPU allowance; up to about 5 seconds was seen to work on the free plan, which Cloudflare does not promise |
| Without the memory object | No `memory_brief` or nightly tidy once deployed. The first search after a write (about 47 ms on the 41-file benchmark) and large writes go over 10 ms |
| KV free plan | 100,000 reads and 1,000 writes a day |
| Sizes | 64 KB per memory file, 2,000 characters per line, 1,000,000 bytes per document, 25 MB per stored file, 45,000 characters per tool result |
| GitHub API | 5,000 requests an hour per token |

## Security

An allowlist of numeric GitHub user ids, checked on every request. A redirect host allowlist and PKCE. A storage token limited to the one memory repo. Never approve a sign-in you did not start. Full threat model: [SECURITY.md](SECURITY.md).

## Measured

**Held-out test, run once.** A second invented memory (47 files) that no search setting was tuned on. Full tables and what to hold against them: [agents](bench/v3/results/v3-agents.md), [search](bench/v3/results/v3.md).

| | v2 | v3 |
|---|---|---|
| Hybrid search, recall@5 (65 queries) | 0.462 | **0.631** |
| of which questions that share at most one word with the answer (30) | 0.100 | **0.400** |
| Changed facts with no mark on the old line: old value in the top 5 (20) | 17 | 17 |
| Search with keywords only, recall@5 | 0.438 | 0.438 |
| Task checklist met from one look at memory, no tools (a brief written by hand: 93%) | 56% | **68%** |
| Task checklist met when the agent uses the memory tools | 90% | 91% |
| Tokens read per task with the tools (without about 1,700 more tokens of instructions and tool descriptions in v3) | 14,017 | **11,321** |
| Facts saved from a session | 24 of 25 | 25 of 25 |
| Saved lines not worth keeping | 19 of 48 | 24 of 58 |
| True lines closed by mistake while saving (they stay as history) | 0 of 6 | 1 of 7 |
| Tokens through the tools to save 10 sessions | 15,168 | 25,874 |

So v3 finds more and reads less per task. Saving a session uses more. It does not yet match a brief written by hand in one call, does not handle unmarked changes better, and does not choose better what to save. The agents were Claude models only.

**Practice set.** On a fictional company's memory (Snoozly Ltd, 41 files), test split of 81 queries, tuned on the other 36. Full tables: [bench/results/latest.md](bench/results/latest.md). The test split had been looked at before v3 was built, so the v3 rows are not held out, and the `also` phrasings were written by someone who knew the memory ([docs/retrieval-v3.md](docs/retrieval-v3.md)).

| Search (test split, 81 queries) | recall@5 | MRR | nDCG@10 |
|---|---|---|---|
| v1: weighted token overlap | 0.469 | 0.408 | 0.413 |
| v2 lexical: BM25F (no model; what a Worker without the optional bindings serves) | 0.660 | 0.603 | 0.615 |
| v2 dense: bge-small-en-v1.5 | 0.728 | 0.575 | 0.621 |
| v2 hybrid: BM25F + dense, reciprocal rank fusion (the default once the optional bindings are added) | 0.667 | 0.626 | 0.649 |
| v2 hybrid + rerank: bge-reranker-base over the top 20 (opt-in) | 0.802 | 0.692 | 0.726 |
| v3 lexical, with other phrasings from the calling agent (`also`) | 0.846 | 0.748 | 0.786 |
| v3 hybrid: score fusion, file description embedded with every line (the default now) | **0.846** | **0.751** | **0.785** |
| v3 hybrid, with other phrasings from the calling agent (`also`) | **0.932** | **0.855** | **0.880** |

| Facts that changed (test split) | Current value ranked first | Old value in the top 5 |
|---|---|---|
| v1, updates recorded with `memory_supersede` (25 queries) | 0.600 | 0.720 |
| v2 hybrid, same queries | 0.800 | 0.000 |
| v3 hybrid, same queries | 0.920 | 0.000 |
| v1, updates written as a plain new line (17 queries) | 0.588 | 0.882 |
| v2 hybrid, same queries | 0.529 | 0.882 |
| v3 hybrid, same queries | 0.412 | 0.882 |

The weak spot: an update written as a plain new line still leaves the old value in the results, and v3 ranks the current one first less often than v2 did. Record changes with `memory_supersede`. Duplicate detection in the `consolidate` command is also weak (recall 0.19).

The benchmark badge is the share of regression floors and targets met. The v2 search code has also been run against real Workers AI, Vectorize and KV ([bench/results/live-check.json](bench/results/live-check.json), CPU in [bench/results/workers-cpu.json](bench/results/workers-cpu.json)).

## Importer and Grok brief

```sh
# Import a Claude memory export into a clone of your memory repo, then review the diff and push
node src/cli/main.ts import ./claude-export --out ../memory --report import-report.md

# Print a short plain-text summary to paste into custom instructions, for an app without connectors
node src/cli/main.ts brief --dir ../memory --max-chars 1500
```

`node src/cli/main.ts --help` lists every command and option.

## Development

```sh
npm ci
npm run check        # typecheck, lint and tests (the first run downloads two models)
npm run build:check  # bundles the Worker without a Cloudflare account
npm run bench        # the benchmark; see bench/README.md
node scripts/demo.ts       # search and supersede on the benchmark corpus
node scripts/demo-docs.ts  # documents and files with in-memory stand-ins
```

Design: [docs/DESIGN.md](docs/DESIGN.md). See [CONTRIBUTING.md](CONTRIBUTING.md). Licence: [MIT](LICENSE).
