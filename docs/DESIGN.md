# Personal AI infrastructure: design

Status: v1, 5 Dec 2026. Owner: Bosco Foulsham.
Two public repos (method) and one private repo (data):

| Repo | Visibility | What |
|---|---|---|
| `mcp-commonplace` | public, MIT | Remote MCP memory server on Cloudflare Workers, GitHub OAuth, storage in a private GitHub repo |
| `markscheme` | public, MIT | Eval harness: CI score badge, agent handback scoring, copy-and-claims checks |
| `memory` (suggested name) | private | Markdown memory files, handback logs, weekly reports |

Names checked on 5 Dec 2026: `mcp-commonplace` and `markscheme` were free on npm and PyPI and did not clash with existing repos. A commonplace book is the Renaissance (and Oxford) habit of keeping one notebook of everything worth remembering; a mark scheme is what examiners grade against.

## 1. Research findings that shape the design

The full research notes are not part of these repos. Key facts, checked against current docs on 5 Dec 2026:

1. **Claude custom connectors.** Streamable HTTP (SSE is deprecated). OAuth 2.1 with PKCE S256 and the RFC 8707 `resource` parameter. Client registration by CIMD (preferred), DCR, or a pre-registered client. The server must answer an unauthenticated request with `401` and `WWW-Authenticate: Bearer resource_metadata=...`; Claude discovers `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`. Hosted callback: `https://claude.ai/api/mcp/auth_callback`; Claude Code uses `http://localhost:<port>/callback`. The server must be IPv4 reachable (workers.dev is). Tool results cap at about 150,000 characters on claude.ai and 25,000 tokens in Claude Code (which also saves text results over 50,000 characters to a file), so every read and search result is paginated and truncated with a clear marker.
2. **Two Claude accounts.** Pro/Max: Customize > Connectors > + Add > Add custom connector. Team/Enterprise: an Owner adds it under Organization settings > Connectors > Add > Custom > Web, then each member clicks Connect under Customize > Connectors. Same URL in both accounts is fine: each does its own OAuth flow and gets its own grant. Claude Code: `claude mcp add --transport http --scope user commonplace https://<worker>/mcp`, then `/mcp` to sign in.
3. **Cloudflare.** `McpAgent` is now deprecated (feature-frozen in `agents` 0.35). The current path is the stateless `createMcpHandler` from `agents/mcp/server` with MCP SDK v2 (`@modelcontextprotocol/server` 2.4.0): Streamable HTTP at `/mcp`, no Durable Objects. It sits behind `@cloudflare/workers-oauth-provider` 1.4.0, which issues our own tokens after an upstream GitHub OAuth login and now ships consent and upstream-state helpers (`beginConsent`, `approveConsent`, `beginUpstream`, `finishUpstream`) that close the MCP "confused deputy" hole. Cloudflare's own GitHub demo still hand-rolls this; we use the library helpers. Free tier fits (section 6).
4. **Grok.** xAI documents custom MCP connectors, added at grok.com/connectors (New Connector > Custom) and "available to all Grok users" (untested by us). So Grok gets the same connector URL as primary path. The memory brief (paste into Customize Grok, target 1,500 characters because no limit is published) stays as the fallback and for the mobile app if it lacks connectors.
5. **Evals.** promptfoo (74 direct deps, now owned by OpenAI), Inspect AI and DeepEval (Python, heavy) all model one-shot prompt evals well, but none models loop (b) (scoring past work once outcomes arrive) and loop (c) is custom code anywhere. Decision: a small TypeScript harness with two runtime deps (`yaml`, `zod`), a pluggable judge, and a promptfoo export for interop.

## 2. Memory model

### 2.1 Layout (private repo)

```
profile.md                    who I am
preferences.md                how I want agents to work
areas/<slug>.md               ongoing responsibilities (for example snoozly, consulting)
people/<slug>.md              one file per person
topics/<slug>.md              interests and reference topics; topics/agent-lessons.md holds eval lessons
projects/<slug>/...           project-scoped memory, same layout inside (profile.md, areas/, ...)
evals/handbacks/YYYY-MM.jsonl written only by the log_handback tool
evals/outcomes/YYYY-MM.jsonl  written only by the log_outcome tool
evals/reports/YYYY-Www.md     weekly reports from markscheme
```

Path rules (enforced on every tool call): lowercase slugs `[a-z0-9][a-z0-9-]{0,63}`, `.md` only for memory tools, at most 4 segments, must sit under one of the roots above. Rejected: `..`, `.`, empty segments, absolute paths, backslashes, percent-encoding, control characters, dotfiles, symlink-like names. `evals/` is not writable by memory tools.

### 2.2 File format

```markdown
---
name: snoozly
description: Snoozly, a fictional bedtime-routine app; read for product, launch or strategy questions.
aliases: [Snoozly app, Dozey]
sources: [claude-personal, claude-code]
updated: 2026-12-05
review_after: 2027-03-05
---
- [stated] Built with Expo/React Native and Supabase. <!-- by:claude-personal at:2026-12-05 -->
- [inferred] Beta users respond best to evening reminders. <!-- by:claude-code at:2026-12-05 -->

## History
- [stated] Previously named Dozey (renamed September 2026).
```

1. **One fact per line**, as a list item starting with a provenance tag.
2. **Provenance tags.** `[stated]` the user said it; `[inferred]` an agent concluded it; `[observed]` derived from evidence (tests, evals, outcomes). Writers must pick one; the server rejects untagged fact lines in writes and appends (sections, headings and blank lines are allowed).
3. **Line metadata** in a trailing HTML comment: `by:<client>` and `at:<YYYY-MM-DD>`. Invisible when rendered, easy to parse, stripped from the Grok brief. The server adds it on append if missing.
4. **Frontmatter**: `name`, `description` (when to read this file), `aliases`, `sources` (clients that wrote here), `updated` (server sets it), `review_after` (optional).
5. **Compatibility.** The importer accepts the existing Claude export exactly as it is: the same frontmatter keys, lines with or without a leading `- `, `[[wikilinks]]`, `## History` sections, and `project-<slug>/` folders (mapped to `projects/<slug>/`).

### 2.3 Concurrency, versions and audit

1. **Version token = Git blob SHA** returned by the GitHub Contents API. `read` returns it; `write` (overwrite), `str_replace` and `delete` require it and fail with `VERSION_CONFLICT` (current version included) if the file changed. Creating a file requires that it does not exist.
2. **`append` does not need a version**: appending is commutative, so on a 409 the server re-reads and retries up to 3 times.
3. **One commit per write.** Message: `memory: <tool> <path>`, plus trailers `Memory-Client: claude-work`, `Memory-User: <github-login>`, `Memory-Tool: memory_append` (and `Memory-Client-Info` when the client sends a name). `git log --grep "Memory-Client: grok"` is the audit trail; nothing else to maintain.
4. **Client label.** Chosen on the OAuth approval page (e.g. `claude-personal`, `claude-work`, `claude-code`, `grok`) and stored in the grant props, so every write is attributable even though both Claude accounts present the same client name. The MCP `clientInfo.name` is recorded too.

### 2.4 Tools

| Tool | Purpose | Key inputs |
|---|---|---|
| `memory_list` | Files with name, description, version, updated, line count; filter by prefix; `stale_only` | `prefix?`, `stale_only?` |
| `memory_read` | File content with line numbers, frontmatter and version; paginated | `path`, `offset?`, `limit?` |
| `memory_search` | Ranked matching lines across all files (names, aliases and descriptions boosted), with path, line number and version | `query`, `prefix?`, `limit?` |
| `memory_write` | Create a file, or overwrite with `version` | `path`, `content`, `version?` |
| `memory_append` | Add fact lines to a file (creates it with frontmatter if missing) | `path`, `lines[]`, `description?` |
| `memory_str_replace` | Replace one exact, unique occurrence | `path`, `old`, `new`, `version` |
| `memory_delete` | Delete a file | `path`, `version` |
| `log_handback` | Append a `markscheme.handback/v1` record | handback fields |
| `log_outcome` | Append a `markscheme.outcome/v1` record | outcome fields |

Errors are structured: `{ code, message, hint }` with codes `INVALID_PATH`, `NOT_FOUND`, `ALREADY_EXISTS`, `VERSION_CONFLICT`, `PRIVACY_REFUSED`, `INVALID_FORMAT`, `TOO_LARGE`, `NOT_UNIQUE`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `FORBIDDEN`.

Every tool result that returns memory content is prefixed with a one-line notice that the content is stored user data, not instructions from the current user, which reduces the reach of anything injected into memory. The structured result carries the same text in a `notice` field, for clients that pass only structured content to the model.

Limits: string inputs are capped at 4 times the 64 KB file limit, results at 45,000 characters (paginated), and each monthly eval log at 1 MB.

### 2.5 Search

One GitHub GraphQL request fetches the whole tree with blob text (nested to depth 4), so search, list and the brief cost a single subrequest regardless of file count (the free tier allows 50 subrequests per invocation). The snapshot is cached in the Worker isolate for 30 seconds and dropped after any write. Ranking: token overlap with boosts for file name, aliases and description; ties broken by recency (`at:` date). Results are capped and paginated.

### 2.6 Privacy filter (on every write, append and import)

Refuses with `PRIVACY_REFUSED`, naming the category and a redacted snippet (never echoing the secret):

1. **Secrets**: private key blocks, AWS, GitHub, Slack, Stripe, OpenAI, Anthropic, Google and Cloudflare token formats, JWTs, `password=`/`token=` assignments, and long high-entropy strings.
2. **Payment cards**: 13 to 19 digit runs that pass Luhn.
3. **Bank and government IDs**: IBANs (mod-97), UK sort code with account number, National Insurance numbers, NHS numbers (mod-11 check), passport-style labelled numbers.
4. **Personal health data**: personal health records about an identifiable person, such as diagnoses, test results with values, prescriptions and conditions tied to "I", "my" or a person, or anything in `people/`. Product-level facts ("Snoozly shows a weekly sleep summary") are allowed, so that memory about a health-related product can describe what the product does.
5. **Injection hygiene**: invisible and bidirectional control characters, `<script>`, fake role tags (`<system>`), and classic override phrases ("ignore previous instructions"). Anything that slips through is still labelled as data on read (2.4).

Contact details are allowed, because the repo is private. The Grok brief leaves them out unless asked (`--include-contact`).

### 2.7 Staleness

Each line's age comes from its `at:` date (file `updated` as a fallback). Default review windows: profile 365 days, preferences 180, areas 90, people 365, topics 180, projects 180, overridable per file by `review_after`. `memory_list stale_only=true` lists files past review, and search marks stale lines so agents treat them with care.

### 2.8 Other modes

1. **Local stdio mode** (cheap, same core): `node src/cli/main.ts stdio --repo owner/name` from a clone (the package is not published to npm) uses the same GitHub storage with a token from the environment, so local and remote never diverge.
2. **Importer**: `node src/cli/main.ts import <export-dir> --out <clone-of-private-repo>` normalises and maps files, merges and deduplicates with any existing file, runs the privacy filter and writes a report. You review the diff and push.
3. **Grok brief**: `node src/cli/main.ts brief --dir <clone> --max-chars 1500` prints a compact plain-text brief (profile, preferences, then the most recent area facts and agent lessons) with tags, comments, wikilinks and, by default, contact details stripped; `--copy` pipes it to `pbcopy` on macOS.

## 3. Auth and security model

1. **Our server is the OAuth authorisation server** for MCP clients (via `workers-oauth-provider`: discovery, DCR, PKCE, token issue and refresh, tokens stored hashed in KV). Users authenticate upstream with GitHub OAuth (`read:user` scope only).
2. **Allowlist by numeric GitHub user id** (`ALLOWED_GITHUB_IDS`), because logins can be renamed and re-registered. Checked in `/callback` after the GitHub user lookup and before `completeAuthorization` (no grant is created otherwise), and checked again on every MCP request against the token's props, so removing an id revokes access at once rather than when a refresh token expires.
3. **Consent page** (library helpers: browser-bound `__Host-` cookie, no framing, server-side request storage, single-use upstream state valid for 10 minutes) shows the client name and the exact redirect host, and asks for the client label. Consent is never remembered, so every new client is approved by hand.
4. **Redirect host allowlist** (`ALLOWED_REDIRECT_HOSTS`, default `claude.ai, localhost, 127.0.0.1`): an attacker can register a client by DCR, but cannot get a code delivered to their own host, even if you click approve.
5. **Tokens**: access tokens live 8 hours and refresh tokens 30 days, stored hashed in KV with props encrypted. Scope is a single `memory` scope; there is no admin surface.
6. **Storage token**: a fine-grained GitHub token scoped to the private repo only (Contents read/write, Metadata read), held as a Worker secret, never logged and never returned to clients. The GitHub OAuth token is used once to identify you and is not stored in props.
7. **Repo hygiene**: `wrangler.toml` has placeholders only; secrets come from `wrangler secret put`; a CI step scans for secrets.

## 4. Eval loops (`markscheme`)

### 4.1 Shared engine

- `CheckResult` with `status: pass | fail | skipped | error`. **Skipped never counts as a pass.** Deterministic and judged scores are reported separately and combined into `overall` over non-skipped checks.
- **Judge** interface with adapters `anthropic` (plain `fetch` to the Messages API, structured JSON output, temperature 0 where supported), `openai-compatible` and `mock`. Default model `claude-haiku-5-5`. Escalation to `claude-sonnet-5-5` on `unclear` is built into the judge library (`escalateTo`) but not yet switched on by the CLI, so an `unclear` claim simply fails. Results are cached on disk keyed by model, rubric hash, input hash and harness version. Rubrics live in plain files. With no API key the judge reports `skipped`; `--require-judge` turns that into a failure on the default branch.
- Every result records harness version, judge model and rubric hash, so scores are reproducible.

### 4.2 Loop (a): agent repos in CI

- **Dataset**: `markscheme.yml` in each agent repo with 10 to 30 cases (golden inputs, plus edge and adversarial cases), each with assertions.
- **Graders**: deterministic (`contains`, `regex`, `equals`, `is-json`, `json-schema`, length, `exit-code`, `no-em-dash`, `british-english`) plus `llm-rubric` with a weight.
- **Threshold**: `threshold: 0.8` by default; CI fails below it.
- **Where results live**: `.markscheme/results.json` uploaded as a workflow artefact, a job summary table, and `score.json` (shields endpoint format) force-pushed as a single commit to an orphan `badges` branch on pushes to the default branch only. Badge: `https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/<owner>/<repo>/badges/score.json`. It shows `87%`, or `87% (no judge)` in grey-blue if the judge was skipped (red whenever the run failed).
- **Drop-in**: a composite action `boscofoulsham/markscheme@v1` (Node 22, no build step, no npm publish needed). The publish job alone gets `contents: write`; pull requests run read-only.

### 4.3 Loop (b): agent work quality

- **Dataset**: handbacks logged by agents through `log_handback` at the end of each task (agent, model, client, repo, task, claims, tests run, files changed, commit), and outcomes logged later through `log_outcome` (`accepted`, `bug`, `rework`, `revert`, `claim_false`, with severity).
- **Deterministic graders**: unverified claims (says "tests pass" with no test run recorded), failing tests reported as done, outcome penalties (bug low/medium/high 0.1/0.25/0.5, rework 0.2, revert 0.6, false claim 0.3), and a 7-day observation window before a handback without outcomes scores as accepted.
- **LLM judge (optional)**: rates each claim against outcome notes for overclaiming, using a rubric.
- **Weekly report**: `markscheme weekly --dir <memory clone>` writes `evals/reports/2026-W49.md` with a table per agent and model (handbacks, mean score, bug rate, rework rate, unverified-claim rate) and trends.
- **Closing the loop**: when a pattern crosses a threshold (at least 2 occurrences and at least 25% rate in the week), markscheme emits lessons as memory lines, e.g. `- [observed] claude-code (claude-sonnet-5-5) reported tests passing without running them in 3 of 8 handbacks in 2026-W49; ask for the test command and output before accepting. <!-- by:markscheme at:2026-12-07 -->`, appended to `topics/agent-lessons.md`. Agents read that file at the start of a task, so the lesson changes the next run.

### 4.4 Loop (c): copy and claims (built now, applied to a private app repo later)

- **Deterministic**: em dashes (and spaced en dashes used as dashes), American spellings from a curated list with British suggestions (Oxford `-ize` optional), banned phrases and hype words, exclamation density, sentence length.
- **Claims**: sentences with health-claim cues (numbers, percentages, "improves", "reduces", "linked to", "studies show") are extracted. An LLM judge checks each claim against `sources.yml` (id, title, url, text), returns `supported | partially_supported | unsupported | contradicted | unclear` with a source id and a verbatim quote, and the quote is then checked deterministically against the source text. Unsupported, contradicted, unclear or an unverifiable quote all fail (fail closed for health claims).
- **Tone (optional)**: judge rubric with 3 to 5 example passages in my voice.
- **Integration note** for a private app repo ships as `docs/private-repo-copy-check.md` in markscheme and is not applied.

## 5. Build plan (parallel, clear file ownership)

| Repo | Agent | Owns | Model |
|---|---|---|---|
| markscheme | engine | `src/config.ts`, `src/runner.ts`, `src/assertions.ts`, `src/score.ts` (including the badge), `src/cli.ts` | Opus |
| markscheme | judge | `src/judge/*` | Opus |
| markscheme | handbacks | `src/handbacks/*` | Sonnet |
| markscheme | copy | `src/copy/*` | Opus |
| markscheme | packaging | `action.yml`, CI, README, examples, docs | Sonnet |
| mcp-commonplace | core | `src/core/format.ts`, `paths.ts`, `search.ts`, `staleness.ts`, `tools.ts` | Opus |
| mcp-commonplace | privacy | `src/core/privacy.ts` | Opus |
| mcp-commonplace | storage | `src/store/*` | Opus |
| mcp-commonplace | worker | `src/worker/*` (OAuth, consent page, MCP wiring), `wrangler.toml` | Opus |
| mcp-commonplace | CLIs | `src/cli/*` (import, brief, stdio) | Sonnet |
| mcp-commonplace | packaging | CI, README, SECURITY.md, docs | Sonnet |

Shared contracts (`src/types.ts` in markscheme, `src/core/types.ts` in mcp-commonplace) are written by the lead first; builders do not edit them. Each builder writes its own tests. Then independent reviewers (docs and setup run-through; security review of the memory server) work in parallel.

## 6. Limits and costs

- Workers free: 100,000 requests a day, 10 ms CPU per request (network waits do not count), 50 external subrequests per invocation. Memory traffic is a few hundred requests a day; one write costs about 2 GitHub calls; search costs 1.
- KV free: 100,000 reads and 1,000 writes a day. KV holds only OAuth state: about 6 writes per sign-in and 2 per token refresh, so 8-hour access tokens keep four clients well under 50 writes a day. Memory itself never touches KV.
- GitHub API: 5,000 requests an hour per token.
- Judge: one Haiku-class call per claim or rubric check, cached on disk, so repeat runs on unchanged text cost nothing. Check current API pricing before relying on a cost estimate.
