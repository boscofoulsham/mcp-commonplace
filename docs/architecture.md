# Architecture

## Request flow

```mermaid
sequenceDiagram
  participant C as MCP client
  participant W as Worker (OAuthProvider)
  participant G as GitHub OAuth
  participant S as GitHub API
  C->>W: POST /mcp (no token)
  W-->>C: 401 + WWW-Authenticate (resource_metadata)
  C->>W: discovery, dynamic registration
  C->>W: GET /authorize (PKCE S256, resource)
  W-->>C: consent page (client name, redirect host, label)
  C->>W: POST /authorize (approve)
  W-->>C: 302 to GitHub (single-use state, PKCE)
  C->>G: sign in
  G-->>W: GET /callback
  W->>G: exchange code, GET /user
  Note over W: allowlist check by numeric id, then issue our own code
  C->>W: token exchange
  C->>W: POST /mcp (Bearer)
  W->>S: tool call using the storage token
  S-->>W: file or commit
  W-->>C: tool result
```

Stored files add two routes outside `/mcp`, for the agent's shell rather than its MCP client:

```mermaid
sequenceDiagram
  participant A as Agent (MCP client)
  participant SH as Agent's shell (curl)
  participant W as Worker
  participant R as R2 bucket
  participant S as GitHub API
  A->>W: memory_request_upload (name, type, size, SHA-256)
  W-->>A: signed upload URL (15 min, one key, bound to the caller's GitHub id)
  SH->>W: PUT /files/upload/<token> (bytes)
  Note over W: verify signature, expiry, allowlist, type, exact size, SHA-256; refuse a used or deleted key
  W->>R: put (R2 checks the SHA-256)
  A->>W: memory_complete_upload (upload_id, description, extracted text)
  W->>R: head (size, checksum)
  W->>S: commit files/<slug>.md
  A->>W: memory_get_file
  W-->>A: signed download URL (10 min)
  SH->>W: GET /files/download/<token>
  W->>R: get
  W-->>SH: bytes, as an attachment
```

## Where the work runs

Workers Free gives a request 10 ms of CPU, with some tolerance. Reading, searching or briefing a whole memory takes more. On 26 December 2026 `memory_brief` used about 2,000 ms on a live server with 78 files (835 KB): Cloudflare killed it every time, and then other calls too, because the isolate had used up its tolerance. So the work has two homes:

- **The Worker** faces the internet: OAuth, consent, the allowlist, scopes, CORS, the landing page, the signature on upload URLs, and downloads, which stream straight from R2.
- **The memory object** (`src/worker/engine.ts`) is one SQLite-backed Durable Object per instance. It does `/mcp`, the reads behind `/api/runs`, hashing and storing uploads, and cron work. Cloudflare's limits page gives an object 30 seconds of CPU per request, and objects are on the Free plan.

```mermaid
flowchart LR
  C[MCP client] -->|Bearer token| W[Worker: token, allowlist, scope]
  W -->|verified caller, over the binding| O[Memory object: tools, search, brief]
  O --> G[GitHub]
  O --> D[D1, R2, KV, Vectorize]
```

The object does the work whenever it is bound. `USE_MEMORY_ENGINE = "off"`, or no binding, does everything in the Worker. The code that does the work (`serve.ts`) is the same in both places, with one difference: **a deployed Worker without the object does not offer `memory_brief` and skips the nightly tidy**. Its instructions tell agents to search and read the rules files instead. `wrangler dev` on localhost, the `stdio` command and the CLI have no such limit: they always offer `memory_brief`, and `wrangler dev` runs the tidy when you trigger it.

How it holds together:

- **Identity.** The object has no address of its own; only the binding reaches it. The Worker verifies the token, then sends the caller's GitHub id, login and client label in one internal header, which it always sets itself, over anything a client sent under that name. The token and cookies are not passed on. The object checks the id against the allowlist again.
- **One request, one context.** Many requests share the object and interleave whenever one waits. Each builds its own MCP server and tool context. What they share holds nothing about a user: the store with its 30-second snapshot, and parsed files.
- **One cache.** Every chat sees the same snapshot, and a write clears it for all of them. In plain Workers each isolate has its own, so another chat can read a line up to 30 seconds late.
- **Sleep.** The object keeps nothing open between requests, and no timer once its background indexing is done (at most about 3 minutes a pass), so Cloudflare can take it out of memory after about 10 seconds without work. Time in memory is what counts against the free allowance (13,000 GB-s a day, about 28 hours of one 128 MB object, so a single object cannot use it up). After a sleep the next call reads GitHub and parses the memory again. A `subscriptions/listen` stream stays open as long as a client likes, so the Worker holds it instead.
- **Failure.** If the object restarts, is overloaded or the day's 100,000 free object requests are used up, the Worker answers `503` with `Retry-After`. It does not do the work itself, because a write may already have happened. An answer sent as an event stream (all 2025-era clients) has already begun with `200` by then. In that case the Worker ends the stream with a JSON-RPC error for each request still open (unless the request ids are longer than about 4,000 characters together). Both answers tell the agent to check first whether a write went through.
- **Nothing is stored in it.** Its SQLite storage stays empty. Git, D1, R2 and KV hold everything.

**The Free plan:** Cloudflare's pages do not agree. The Durable Objects limits page gives 30 seconds with no plan named. Its FAQ says objects have the same CPU limits as Workers and links to a table that says 10 ms for Free. So it was measured: on 26 December 2026, on the Free plan, a throwaway object used about 5 seconds of CPU in one request and was not stopped. That is far more than the work below needs, but Cloudflare does not promise it; [deploy.md](deploy.md#switch-to-the-memory-object) says what to look at and how to switch the object off.

CPU itself, measured in Node on 26 December 2026 on that 78-file memory, main thread only, on a busy machine:

| `memory_brief` | Before | After |
|---|---|---|
| First call in a new process (much of it the engine compiling code) | 1,520 to 1,710 ms | 680 to 730 ms |
| Nothing cached, code already compiled | 1,350 to 1,410 ms | 600 to 640 ms |
| Another task, memory unchanged | 760 to 910 ms | 70 to 85 ms |
| The same task again | 770 to 860 ms | 43 to 46 ms |
| First after a write | 1,500 to 1,760 ms | 200 to 260 ms |

`tests/brief-speed.test.ts` keeps an eye on it with an invented memory of the same size.

## Components

| Component | Role |
|---|---|
| `src/worker/index.ts` | Entry point: decides who may ask. `OAuthProvider` serves discovery, registration, token and `/mcp` routes; config is validated first and a misconfigured Worker answers with a clear 500 |
| `src/worker/serve.ts` | Does the work of a verified `/mcp` request, in the object or in the Worker, and holds the list of cron jobs |
| `src/worker/engine.ts`, `engine-client.ts` | The memory object, and the Worker's side of it (when to use it, how the caller travels) |
| `src/worker/auth.ts`, `consent-page.ts` | Default handler: landing page, consent, GitHub sign-in, the allowlist gate |
| `src/worker/config.ts`, `allowlist.ts` | Parse and validate vars and secrets; allowlist and redirect host checks. Pure, tested in plain Node |
| `src/worker/files.ts` | File storage over HTTP: `PUT /files/upload/<token>` and `GET /files/download/<token>`, served before the OAuth provider, and the file tool dependencies built from the `FILES` binding and `FILE_URL_SECRET` |
| `src/worker/rate-limit.ts` | Optional rate limiting from the `AUTH_RATE_LIMITER` (per IP, auth endpoints, checked before the OAuth provider) and `MCP_RATE_LIMITER` (per user, `/mcp`) bindings; absent bindings mean no limit |
| `src/worker/retrieval.ts` | v2: builds the optional hybrid-search dependencies (Workers AI, Vectorize) from the bindings, and the self-filling index; absent bindings mean lexical search |
| `src/mcp/` | Registers the tools (with output schemas), the `memory://` resources and the two prompts on an `McpServer` (MCP SDK v2); serves 2025-era and 2026-07-28 clients |
| `src/worker/runs-api.ts`, `nightly.ts` | The read-only `/api/runs` route, and the nightly tidy's entry point |
| `src/worker/index-work.ts` | The queue all vector index work goes through, with a time limit on every call |
| `src/core/` | Path rules, file format and line ids, temporal rules, v1 search (kept as the benchmark baseline), the retrieval engine (`retrieval/`), the brief (`brief/`, `brief-tool.ts`), session saving, undo and tidy (`session/`, `session-tools.ts`), live runs (`runs/`, `run-tools.ts`), consolidation (`consolidate/`), staleness, privacy filter, tool handlers (`tools.ts` for memory files, `doc-tools.ts` and `documents.ts` for saved documents, `file-tools.ts` and `files.ts` for stored files and their signed URLs, `tool-kit.ts` for what they share). No Workers or Node imports |
| `src/store/` | `MemoryStore` implementations: GitHub (REST and one GraphQL snapshot), plus an in-memory and a filesystem store for tests and the CLI. `BlobStore` implementations for file bytes: R2 (`r2.ts`) and an in-memory fake (`blobs-memory.ts`). `index/`: embedders, vector indexes and incremental index sync |
| `src/cli/` | `import`, `brief`, `stdio`, `reindex` and `consolidate` commands |
| `bench/` | The benchmark: fictional corpus, gold labels, six suites, the markscheme suite, and the held-out set (`v3/`) |

Each MCP request builds its own `McpServer` and tool context from that request's token props, so nothing about one user or client can leak into another request. Only the GitHub store and its 30-second snapshot are reused across requests; they hold the storage token and no per-user state.

## Storage

- GitHub is the only store for memory. Live run state is separate, in D1 ([runs.md](runs.md)). Reads use the Contents API; the snapshot used by list, search, the brief and session saving is one GraphQL request with the text of every file at the root and in `areas/`, `people/`, `topics/`, `projects/`, `docs/` and `files/`. The number of requests does not grow with the number of files (the free plan allows 50 subrequests per invocation), but the download and the CPU time to read it grow with the size of the memory.
- The snapshot has nothing from `evals/`, which grows with every save and handback, or from folders the server does not know. Save records and tidy logs are read one file at a time, by the tools that need them. Only `memory_clean_up_files` reads the whole repository, because it must see every mention of a stored file.
- The head commit and the list of the root come from one commit object, and each folder's id is compared with that list. If the branch moved while GitHub answered, the snapshot is read again (up to 3 times, then `UPSTREAM_ERROR`), so a head is never paired with files of another commit.
- The snapshot is cached in memory for 30 seconds and dropped after any write. With the memory object there is one such cache. In plain Workers there is one per isolate, so list, search and the brief can miss another isolate's write for up to 30 seconds. Documents, files, session saves, undos and the tidy read afresh.
- Writes are one commit each, with `Memory-Client`, `Memory-User` and `Memory-Tool` trailers. Optionally set `COMMIT_AUTHOR_NAME` and `COMMIT_AUTHOR_EMAIL`.
- Saved documents are Markdown in the same repo (`docs/<slug>/`), so they are read, searched, versioned and reverted like memory files. A document over 64 KB is several files, and a save writes them all in one commit with GitHub's GraphQL `createCommitOnBranch`, which applies only if the branch still points at the commit the server read: one request, all or nothing. That mutation takes no author, so these commits are authored by the storage token's owner and `COMMIT_AUTHOR_NAME`/`COMMIT_AUTHOR_EMAIL` do not apply; the `Memory-*` trailers are in the message as usual ([memory-format.md](memory-format.md#documents)).
- File bytes are in R2 when the optional `FILES` bucket is bound; Git holds only `files/<slug>.md` (size, SHA-256, R2 key, extracted text). Git history keeps old metadata but not old bytes: deleting a stored file deletes its bytes for good.
- KV holds OAuth state (registered clients, grants and hashed tokens, with props encrypted by the library) and, only when hybrid search is on, small index manifests (`idx:<path>`, `retrieval:head`) that hold vector ids and hashes, never memory text. It must be bound as `OAUTH_KV`.
- The vector index can miss a line, in a rare case. Vectors and manifests are two stores, so a restart in the middle of an update can leave them different. Normally the next search or the nightly job sees that and repairs it. It cannot if a delete reached Vectorize, the restart came before the manifest said so, and the same line was put back before the next repair: the manifest then lists a vector that is gone. Keyword search still finds the line, because it reads the file itself. Saving the file unchanged does not help. Rewording the line does, or removing it, saving, and adding it again. The opposite, a vector of a line that is gone, is harmless: search shows only lines that are in the files.

## Configuration

Vars (in `wrangler.toml`): `MCP_RESOURCE`, `ALLOWED_GITHUB_IDS`, `ALLOWED_REDIRECT_HOSTS`, `MEMORY_REPO`, `MEMORY_BRANCH`, `COMMIT_AUTHOR_NAME`, `COMMIT_AUTHOR_EMAIL`, `USE_MEMORY_ENGINE`, `RERANK`, `TIDY`, `DASHBOARD_ORIGINS`. Secrets (via `wrangler secret put`): `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `MEMORY_GITHUB_TOKEN`, and `FILE_URL_SECRET` only with file storage. `MEMORY_ENGINE` binds the memory object and comes with the code. Optional bindings: `RUNS_DB` (D1) for live runs; `AI`, `VECTORIZE` and `INDEX_KV` for hybrid search; `FILES` (R2) for stored files; `AUTH_RATE_LIMITER` and `MCP_RATE_LIMITER` for rate limiting. Any value still containing `<` or `>` is treated as a placeholder and stops the Worker serving.

## Token lifetimes

Access tokens last 8 hours and refresh tokens 30 days. The allowlist is re-checked on every request, so lifetimes affect KV writes, not revocation.

## Why these choices

- **Stateless `createMcpHandler`, not `McpAgent`.** `McpAgent` is deprecated (feature-frozen). The stateless handler serves Streamable HTTP at `/mcp` and keeps no session. The memory object is there for its CPU limit, not for state: any request works without it. The trade-off is that server-to-client requests (sampling, pushed elicitation) are unavailable to 2025-era clients, which this server does not need.
- **Own authorisation server.** GitHub OAuth apps lack discovery and dynamic registration, which MCP clients expect. The Worker is the authorisation server and GitHub is only the identity provider.
- **Library consent helpers.** `workers-oauth-provider` 1.4.0 ships helpers that bind consent and upstream state to the browser and keep the request in server-side storage. Cloudflare's own demo still hand-rolls this, so we use the library.
- **No client identity documents.** CIMD is off; clients register dynamically. The redirect host allowlist, not the client's claimed identity, is what stops codes reaching a stranger.
- **Documents need tool calls only; file bytes need an HTTP client.** Everything about a document works from any MCP client, and a text too long for one call is saved in pieces (`append_to_version`). Uploading bytes needs something that can hash a file and send a PUT, and there is deliberately no base64 tool for clients that cannot: a model would have to write out every byte, and one wrong character corrupts the file. [clients.md](clients.md#documents-and-files) lists what each kind of client can do.
- **Signed URLs for bytes.** A tool call is the wrong pipe for a 20 MB PDF, and an agent's shell has no OAuth token. So the tools hand out short-lived URLs signed with HMAC-SHA256 over their claims (operation, one storage key, size, type, SHA-256, expiry, GitHub id), and the Worker checks them, plus the allowlist, on every use. R2 presigned S3 URLs were the alternative; they would need separate R2 API credentials and could not re-check the allowlist.
- **Tool result sizes.** Results are capped at 45,000 characters and paginated, so they stay inline in Claude Code (which moves text over 50,000 characters to a file) and well below claude.ai's roughly 150,000-character limit.

## Modes

The same core runs in three places: the Worker (remote), `stdio` (local process, same GitHub repo) and the CLI commands (`import` and `brief` read or write a local clone). Store implementations share one `MemoryStore` interface, so tools do not know which they are running on.
