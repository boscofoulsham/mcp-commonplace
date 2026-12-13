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

## Components

| Component | Role |
|---|---|
| `src/worker/index.ts` | Entry point. `OAuthProvider` serves discovery, registration, token and `/mcp` routes; config is validated first and a misconfigured Worker answers with a clear 500 |
| `src/worker/auth.ts`, `consent-page.ts` | Default handler: landing page, consent, GitHub sign-in, the allowlist gate |
| `src/worker/config.ts`, `allowlist.ts` | Parse and validate vars and secrets; allowlist and redirect host checks. Pure, tested in plain Node |
| `src/worker/rate-limit.ts` | Optional rate limiting from the `AUTH_RATE_LIMITER` (per IP, auth endpoints, checked before the OAuth provider) and `MCP_RATE_LIMITER` (per user, `/mcp`) bindings; absent bindings mean no limit |
| `src/worker/retrieval.ts` | v2: builds the optional hybrid-search dependencies (Workers AI, Vectorize) from the bindings, and the self-filling index; absent bindings mean lexical search |
| `src/mcp/` | Registers the tools (with output schemas), the `memory://` resources and the two prompts on an `McpServer` (MCP SDK v2); serves 2025-era and 2026-07-28 clients |
| `src/core/` | Path rules, file format and line ids, temporal rules, v1 search (kept as the benchmark baseline), the v2 retrieval engine (`retrieval/`), consolidation (`consolidate/`), staleness, privacy filter, tool handlers. No Workers or Node imports |
| `src/store/` | `MemoryStore` implementations: GitHub (REST and one GraphQL snapshot), plus an in-memory and a filesystem store for tests and the CLI. `index/`: embedders, vector indexes and incremental index sync |
| `src/cli/` | `import`, `brief`, `stdio`, `reindex` and `consolidate` commands |
| `bench/` | The benchmark: fictional corpus, gold labels, four suites, the markscheme suite |

Each MCP request builds its own `McpServer` and tool context from that request's token props, so nothing about one user or client can leak into another request. Only the GitHub store and its 30-second snapshot are reused across requests; they hold the storage token and no per-user state.

## Storage

- GitHub is the only store for memory. Reads use the Contents API; the whole-tree snapshot used by list, search and the brief is one GraphQL request, so cost does not grow with file count (the free plan allows 50 subrequests per invocation).
- The snapshot is cached in the isolate for 30 seconds and dropped after any write.
- Writes are one commit each, with `Memory-Client`, `Memory-User` and `Memory-Tool` trailers. Optionally set `COMMIT_AUTHOR_NAME` and `COMMIT_AUTHOR_EMAIL`.
- KV holds OAuth state (registered clients, grants and hashed tokens, with props encrypted by the library) and, only when hybrid search is on, small index manifests (`idx:<path>`, `retrieval:head`) that hold vector ids and hashes, never memory text. It must be bound as `OAUTH_KV`.

## Configuration

Vars (in `wrangler.toml`): `MCP_RESOURCE`, `ALLOWED_GITHUB_IDS`, `ALLOWED_REDIRECT_HOSTS`, `MEMORY_REPO`, `MEMORY_BRANCH`, `COMMIT_AUTHOR_NAME`, `COMMIT_AUTHOR_EMAIL`. Secrets (via `wrangler secret put`): `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `MEMORY_GITHUB_TOKEN`. Any value still containing `<` or `>` is treated as a placeholder and stops the Worker serving. Optional bindings: `AI`, `VECTORIZE` and `INDEX_KV` for hybrid search; `AUTH_RATE_LIMITER` and `MCP_RATE_LIMITER` for rate limiting.

## Token lifetimes

Access tokens last 8 hours and refresh tokens 30 days. The allowlist is re-checked on every request, so lifetimes affect KV writes, not revocation.

## Why these choices

- **Stateless `createMcpHandler`, not `McpAgent`.** `McpAgent` is deprecated (feature-frozen). The stateless handler serves Streamable HTTP at `/mcp` without Durable Objects. The trade-off is that server-to-client requests (sampling, pushed elicitation) are unavailable to 2025-era clients, which this server does not need.
- **Own authorisation server.** GitHub OAuth apps lack discovery and dynamic registration, which MCP clients expect. The Worker is the authorisation server and GitHub is only the identity provider.
- **Library consent helpers.** `workers-oauth-provider` 1.4.0 ships helpers that bind consent and upstream state to the browser and keep the request in server-side storage. Cloudflare's own demo still hand-rolls this, so we use the library.
- **No client identity documents.** CIMD is off; clients register dynamically. The redirect host allowlist, not the client's claimed identity, is what stops codes reaching a stranger.
- **Tool result sizes.** Results are capped at 45,000 characters and paginated, so they stay inline in Claude Code (which moves text over 50,000 characters to a file) and well below claude.ai's roughly 150,000-character limit.

## Modes

The same core runs in three places: the Worker (remote), `stdio` (local process, same GitHub repo) and the CLI commands (`import` and `brief` read or write a local clone). Store implementations share one `MemoryStore` interface, so tools do not know which they are running on.
