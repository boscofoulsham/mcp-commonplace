# Live run state

What each piece of work is doing right now, for agents and dashboards. It is contract A of
[v3-contracts.md](v3-contracts.md). It lives in Cloudflare D1, never in Git, so it does not appear in the
memory repo and `memory_search` does not see it.

## Turning it on

```sh
npx wrangler d1 create mcp-commonplace-runs
```

Uncomment the `[[d1_databases]]` block at the end of `wrangler.toml`, put in the `database_id` that was
printed, and redeploy. The Worker creates its own tables on first use. Without the `RUNS_DB` binding the
run tools answer `NOT_CONFIGURED`, `/api/runs` answers 503, and everything else works as before. Local
stdio mode has no run store and answers `NOT_CONFIGURED`.

## Tools

| Tool | Use |
|---|---|
| `run_start` | Start a run: `title`, and optionally `repo`, `chat_url`, `agent`, `parent_id`, `status`, `needs` |
| `run_update` | Change `status`, `needs`, `title`, `repo`, `chat_url` or `agent`, and/or add one `event` |
| `run_finish` | `status` `done` or `failed` with a `result`, optionally a last `event` |
| `run_list` | Newest activity first; filter by `status`, `open_only`, `repo`, `parent_id`; `id` gives one run with its events |

Any app that speaks MCP can use them. There are no hooks or prompts to install. Each result is readable
text and `structuredContent` (`{ notice, run }`, `{ notice, run, event }`, `{ notice, runs, truncated }`
or `{ notice, run, events, events_truncated }`).

## Rules

- A status you give wins. `needs` without a status means `needs_you`. `needs` is kept only while the
  status is `needs_you`; with any other status it is dropped. `needs: null` removes the question and
  leaves the status alone.
- A finished run (`done` or `failed`) still takes events and changes of title, repo, chat link or agent,
  but no new status, except `run_update` with `status: "running"`, which reopens it and clears `result`.
- `run_finish` may be repeated with the same status and result: nothing changes, and an identical event
  is not stored twice. A different status or result is refused (`INVALID_FORMAT`). If a run was marked
  done or failed by `run_update`, `run_finish` with that status adds the result.
- `parent_id` must be one of your own runs.
- `kind`, `text` and `data` go inside `event`. Sent beside it, `run_update` and `run_finish` refuse the
  whole call, so a check or handback is never dropped while the answer says ok.
- A `check` event needs `data.claim` and `data.verdict` (`verified`, `refuted`, `unproven`, `skipped`);
  `evidence` and `checker` are `null` when not given. Other keys are kept.
- Events are ordered by time; events with the same time stay in the order they were written. Writes from
  several agents at once are all kept.
- Each run belongs to the signed-in GitHub user id. Nobody else can see or change it.
- Every text field, including every key and value in `data`, goes through the same privacy filter as
  memory (`PRIVACY_REFUSED`). A nested value is judged under every key above it, so anything inside a
  `password` or `token` object counts as one. URLs are also scanned percent-decoded.
- A long random id on its own looks like a secret and is refused. Put a session link in `chat_url`, or
  the id in `data` under `id`, `session_id`, `run_id`, `thread_id`, `job_id` or a similar work id key.
  Known token formats are refused there too.
- `chat_url` and `needs.url` must be `https` with no user name or password.
- Extra fields beyond the contract: `events[].id`, `events_truncated`, `truncated`, `notice`.

## Limits

| What | Most |
|---|---|
| title, repo | 200 characters, one line |
| agent | 100 characters, one line |
| result, event text | 4,000 characters |
| needs.question | 1,000 characters |
| needs.options | 10 of 200 characters |
| URLs | 2,000 characters |
| event.data | 8,000 characters of JSON, 6 levels deep |
| events per run | 2,000 stored (`TOO_LARGE` after that); the newest 500 are returned |
| `limit` | 200 (default 50) |

Emoji are fine. Emoji joined from several (a family, a profession) are refused as `PRIVACY_REFUSED`, as in memory
lines: they hold an invisible character, and the filter refuses those because they can hide instructions.

A tool result also stays under 45,000 characters: a long list or event history is cut and marked
`truncated` or `events_truncated`.

## HTTP, for dashboards

Read only, with the same sign-in as `/mcp`.

```text
GET /api/runs?status=&open_only=&repo=&parent_id=&limit=   { "runs": [Run] }
GET /api/runs/:id                                          { "run": Run, "events": [Event], "events_truncated": false }
```

`status` may be repeated or comma-separated. Errors are `{ "error", "message" }`: 400 bad query, 401 no
valid token, 403 not allowed, 404 no such run, 405 any method but `GET` and `OPTIONS`, 503 no `RUNS_DB`.
Responses are `Cache-Control: no-store`.

### Getting a token

A dashboard signs in like any MCP client: it registers at `/oauth/register`, sends the user to
`/authorize` (scope `memory`, PKCE S256) and exchanges the code at `/oauth/token`, then sends
`Authorization: Bearer <token>`. The token is the same kind `/mcp` takes, so it can also write memory:
keep it as carefully. The host of the dashboard's redirect URI must be in `ALLOWED_REDIRECT_HOSTS`.

A browser page on another origin also needs that origin in `DASHBOARD_ORIGINS` (a var in
`wrangler.toml`): exact `https` origins, comma-separated, for example `https://dashboard.example.com`.
The default is none. The server never answers `*` and never allows credentials on `/api`. A value that is
not an exact origin counts as a configuration error, and the server does not serve until it is fixed.

### Why `/api` is not a protected route of the OAuth library

The library only protects paths under a token's audience, which here is the `/mcp` URL. Widening that
resource would change the audience of every token. So `src/worker/runs-api.ts` checks the token itself:
issued by this server, not expired, bound to exactly this server's `/mcp` URL, presented on that origin,
account on the allowlist (checked on every request), scope `memory`.

## Building against it without a deployment

```sh
node scripts/fake-runs.ts 8787
```

This listens on 127.0.0.1 with invented Snoozly Ltd runs in memory: `GET /api/runs` and
`GET /api/runs/:id` as above, `POST /tools/run_start` (and the other three) with the tool's input as JSON,
and a real MCP endpoint at `/mcp`. It has no sign-in and sends CORS headers to pages on `localhost` or
`127.0.0.1` only.

In code, `InMemoryRunStore` (`src/store/runs-memory.ts`) is a `RunStore` with the same behaviour as the
D1 store; `tests/runs-contract.test.ts` runs the rules against both.

## Storage

Two tables, `runs` and `run_events`, with indexes for the list queries. Each isolate runs the `CREATE ...
IF NOT EXISTS` batch on first use; first calls that arrive together may each run it. Every statement is
prepared with bound values and scoped by owner. Each write is one `batch` (a transaction) whose SQL
carries the status rules, so concurrent writers cannot lose each other's work. Nothing is deleted by the
server.
