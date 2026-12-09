# MCP specification support

What mcp-commonplace v2 supports from the MCP specification, checked on 9 December 2026 against the installed packages: `@modelcontextprotocol/server` 2.4.0 (with `@modelcontextprotocol/core` 2.4.0), `agents` 0.35.0 (`createMcpHandler` from `agents/mcp/server`) and `@cloudflare/workers-oauth-provider` 1.4.0. The spec pages are the [2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog) and the 2025-11-25 revision.

Every row names the code or test that shows it. Library paths are under `node_modules/`; line numbers are for the versions above. "SDK automatically" means the SDK does it for any server built on it and a test here shows it happening for this server; it is not code we wrote.

## How the two protocol eras are served

The Worker (and `tests/mcp-*.test.ts`) uses `createMcpHandler` from `agents/mcp/server`. That wrapper hands every request to the SDK's own `createMcpHandler` with `legacy: "reject"` and routes the requests the SDK classes as 2025-era (no `_meta` envelope claim, see `isLegacyRequest`) to a stateless compatibility lane that builds a fresh server per request (`agents/dist/handler-stateless-B5hU3dxK.js:280`, `:300`, `:329`). So:

- **2025-era clients** (`initialize`, then requests with an `MCP-Protocol-Version` header) get a stateless server per POST. `initialize` negotiates one of `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07` (`@modelcontextprotocol/core/dist/schemas-DscsoNZN.mjs:6`; `@modelcontextprotocol/server/dist/mcp-oHn3ureC.mjs:1166`). An `initialize` asking for `2026-07-28` without the envelope is answered with `2025-11-25`, the newest 2025-era version.
- **2026-07-28 clients** send no `initialize`. Each request carries `io.modelcontextprotocol/protocolVersion`, `clientInfo` and `clientCapabilities` in `_meta`; the SDK validates them, seeds the client identity and serves the request on a per-request server (`@modelcontextprotocol/server/dist/index.mjs:1134`, `:1207`). The only modern revision is `2026-07-28` (`@modelcontextprotocol/server/dist/src-DdvbAHrR.mjs:574`).

Both eras use one factory (`buildServer` in `src/mcp/register.ts`), so they cannot drift apart. `tests/mcp-compat.test.ts` drives both through the real handler and checks they list the same tools in the same order and return the same `memory_search` result.

## Support table

| Feature | Spec version | Status in mcp-commonplace | Evidence |
|---|---|---|---|
| `initialize` handshake | 2025-11-25 and earlier | Supported by SDK automatically (stateless lane) | `mcp-oHn3ureC.mjs:1166`; `tests/mcp-compat.test.ts` "initialize negotiates 2025-11-25" |
| Older 2025 versions (2025-06-18, 2025-03-26) | 2025-era | Supported by SDK automatically | `schemas-DscsoNZN.mjs:6`; `tests/mcp-compat.test.ts` "older 2025 versions" |
| No `initialize`; per-request `_meta` envelope (protocolVersion, clientInfo, clientCapabilities) | 2026-07-28 | Supported by SDK automatically. `clientInfo.name` is recorded, sanitised, in commit trailers | `index.mjs:1134`; `tests/mcp-compat.test.ts` "there is no initialize"; `tests/register.test.ts` "records a sanitised clientInfo name" |
| `server/discover` | 2026-07-28 | Supported by SDK automatically; returns supported versions, capabilities and our instructions | `mcp-oHn3ureC.mjs:827`, `:1187`; `tests/mcp-compat.test.ts` "server/discover advertises" |
| `UnsupportedProtocolVersionError` (-32022) | 2026-07-28 | Supported by SDK automatically | `index.mjs:1134`; `tests/mcp-compat.test.ts` "refuses an unsupported protocol version" |
| Standard `Mcp-Method` / `Mcp-Name` headers | 2026-07-28 | Enforced by SDK automatically (-32020 on a missing or mismatched header) | `src-DdvbAHrR.mjs:5130`; `tests/mcp-compat.test.ts` "enforces the standard Mcp-Method header" |
| `resultType: "complete"` and `io.modelcontextprotocol/serverInfo` in result `_meta` | 2026-07-28 | Supported by SDK automatically | `tests/mcp-compat.test.ts` "tools/list carries the cache hint, and tools/call memory_search works" |
| Deterministic `tools/list` order | 2026-07-28 (SHOULD) | Supported: tools are registered in `TOOLS` order and the SDK lists its registry in insertion order | `src/mcp/register.ts`; `mcp-oHn3ureC.mjs:1589`; `tests/mcp-compat.test.ts` "list tools in the same order on every request" |
| `outputSchema` and `structuredContent` on every tool | 2025-06-18 onwards | Supported: `src/mcp/output-schemas.ts` gives each tool a loose zod schema; the SDK validates every successful result against it (`isError` results are skipped) and reports a mismatch as an `isError` result | `mcp-oHn3ureC.mjs:1648`, `:1651`, `:1615`; `tests/mcp-output-schemas.test.ts` (every tool, both eras) |
| Cache hints `ttlMs` / `cacheScope` | 2026-07-28 | Supported. All `private`. `tools/list`, `prompts/list`, `resources/templates/list`, `server/discover`: 1 hour (they change only with a deployment). `resources/list`: 30 seconds (the server's own snapshot cache). `resources/read`: 0 (a read must show the agent's own write). Not sent on the 2025 wire, by SDK design | `src/mcp/register.ts` `CACHE_HINTS`; `src/mcp/resources.ts`; `mcp-oHn3ureC.mjs:868`, `:971`, `:1751`; `tests/mcp-compat.test.ts`, `tests/mcp-resources.test.ts`, `tests/mcp-prompts.test.ts` |
| Resources and resource templates | 2024-11-05 onwards | Supported: template `memory://{+path}`; list from the snapshot (sorted, no `evals/`); read as `text/markdown` with the data notice first and the version in `_meta`; paths checked with `normalisePath` | `src/mcp/resources.ts`; `src-DdvbAHrR.mjs:7470` (`{+var}` matches across `/`); `tests/mcp-resources.test.ts` |
| Resource not found is -32602 | 2026-07-28 | Supported by SDK automatically, on both eras | `tests/mcp-resources.test.ts` "answers a missing file with resource-not-found" |
| Prompts (`session-brief`, `remember`) | 2024-11-05 onwards | Supported | `src/mcp/prompts.ts`; `tests/mcp-prompts.test.ts` |
| `traceparent` / `tracestate` in `_meta` | 2026-07-28 (SEP-414) | Accepted and ignored. The SDK defines the key but does nothing with it at runtime, and this server has no tracing backend | `schemas-DscsoNZN.mjs:78` (the only definition; no runtime use); `tests/mcp-compat.test.ts` "accepts a W3C traceparent" |
| Multi round-trip requests (`input_required`) | 2026-07-28 | Not used. The SDK supports it for `tools/call`, `prompts/get` and `resources/read`, but no memory tool needs more input mid-call: a missing version or a conflict is a structured error the agent retries | `mcp-oHn3ureC.mjs:769` |
| Server-to-client requests (sampling, elicitation, roots) | 2025-11-25 | Not used. The stateless 2025 lane refuses them by design; sampling and roots are deprecated in 2026-07-28 | `handler-stateless-B5hU3dxK.js:154` (the legacy adapter fails such requests at once) |
| Tasks | 2025-11-25 (experimental), 2026-07-28 extension `io.modelcontextprotocol/tasks` | Not supported. SDK 2.4.0 marks the 2025 task vocabulary "no SDK runtime" and has no 2026 tasks extension. Every tool here finishes within one request | `schemas-DscsoNZN.mjs:16`; no `io.modelcontextprotocol/tasks` string in `@modelcontextprotocol/server/dist` or `core/dist` |
| `subscriptions/listen` and list-changed notifications | 2026-07-28 | Not used. The SDK routes `subscriptions/listen`, but this server never changes its tool, prompt or template lists at runtime, and memory changes come from the client's own tool calls | `index.mjs:1172` |
| `x-mcp-header` tool parameters | 2026-07-28 | Not used: no tool argument belongs in an HTTP header | `src-DdvbAHrR.mjs:4555` (SDK support exists) |
| OAuth `iss` in the authorisation response (RFC 9207) | 2026-07-28 (SHOULD) | Supported by the OAuth library automatically; metadata advertises `authorization_response_iss_parameter_supported` | `@cloudflare/workers-oauth-provider/dist/oauth-provider.js:3471`, `:5791` |
| Client ID Metadata Documents (CIMD) | 2025-11-25 onwards | Off on purpose (DESIGN section 3). Dynamic Client Registration stays on, though 2026-07-28 deprecates it; the redirect host allowlist is what stops codes reaching a stranger | `oauth-provider.js:3455`; `src/worker/index.ts`; `tests/worker-auth.test.ts` "publishes authorisation server metadata with DCR, S256 and no CIMD" |

## What a 2025-era client loses

Nothing that this server offers. Cache hints, `resultType` and `serverInfo` in `_meta` exist only on the 2026-07-28 wire; tools, `structuredContent`, `outputSchema`, resources and prompts are the same on both, which `tests/mcp-compat.test.ts`, `tests/mcp-output-schemas.test.ts`, `tests/mcp-resources.test.ts` and `tests/mcp-prompts.test.ts` check by running each against both eras.
