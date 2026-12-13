# Security

## Supported versions

This is a young project. Only the latest commit on `main` receives security fixes.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting: on the repository, open the Security tab and choose "Report a vulnerability". I aim to acknowledge within a few days. Please include steps to reproduce and the version or commit.

## What this protects

A deployment holds your personal memory in a private GitHub repo, a storage token for that repo and a small amount of OAuth state in Cloudflare KV. With v2's optional hybrid search switched on, it also holds embeddings of your memory in Vectorize and index manifests in a second KV namespace (see "v2: hybrid search and consolidation" below). The main assets are the memory contents and the ability to write to them. The server is built for one person (or a very small allowlist), not as a multi-tenant service.

## Threat model and mitigations

| Threat | Mitigation |
|---|---|
| A stranger signs in | Allowlist by numeric GitHub user id (`ALLOWED_GITHUB_IDS`), checked in `/callback` after the GitHub user lookup and before any grant is created. Ids, not logins, because logins can be renamed and re-registered. |
| Access outlives removal from the allowlist | The id is checked again against the token's props on every MCP request, so removing it takes effect at once, not when a refresh token expires. |
| Authorisation code sent to an attacker (open redirect, malicious dynamic registration) | Redirect host allowlist (`ALLOWED_REDIRECT_HOSTS`, default `claude.ai, localhost, 127.0.0.1`). An attacker can register a client but cannot get a code delivered to their own host, even if you approve. The consent page shows the exact host. |
| Confused deputy (a registered client reuses your earlier approval or forges the flow) | The library's consent helpers: browser-bound `__Host-` cookie, no framing, request kept in server-side storage, single-use upstream state valid for 10 minutes. Consent is never remembered, so every new client is approved by hand. |
| Code interception or downgrade | PKCE S256 only (plain PKCE is not offered by the library), `resource` binding to the MCP URL, redirect URI bound to the code exchange. The upstream GitHub leg also uses PKCE S256. |
| KV or log disclosure | Tokens are stored hashed and props encrypted by the library. Access tokens last 8 hours, refresh tokens 30 days. The GitHub OAuth token is used once to identify you and is never stored. Errors name settings, never values. |
| Storage token theft | A fine-grained GitHub token limited to the one memory repo (Contents read and write, Metadata read), held as a Worker secret, never logged and never returned to clients. Rotate it by setting a new secret. |
| Sensitive data written to memory | Privacy filter on every write, append, edit and import: secrets, payment cards, bank and government ids, personal health records, and injection markers. `memory_str_replace` rescans every line the edit touches, so a secret cannot be assembled from two harmless halves. Findings are reported with redacted snippets. |
| Resource exhaustion | Inputs are length-capped, files are capped at 64 KB and monthly eval logs at 1 MB, all regexes in the read and privacy paths run in linear time, and a snapshot costs one GitHub request. |
| Path traversal and writes outside the layout | Every path is normalised: lowercase slug segments only, `.md` only, at most 4 segments, under known roots. Rejected: `..`, `.`, empty segments, absolute paths, backslashes, percent-encoding, control and non-ASCII characters, dotfiles. Memory tools cannot write to `evals/`. |
| Silent tampering | One commit per write, with `Memory-Client`, `Memory-User` and `Memory-Tool` trailers. `git log --grep "Memory-Client: grok"` is the audit trail, and any change can be reverted. |
| Secrets committed to this repo | `wrangler.toml` holds placeholders only; real values go in the gitignored `wrangler.local.toml` and `wrangler secret put`. A value containing a placeholder marker makes the Worker refuse to serve. CI runs a secret scan. |

## Prompt injection: what is and is not solved

Memory is text that an agent reads and may act on, so it is an injection channel. Anyone or anything that can write to your memory can try to steer your agents later.

What the server does:

- Every result that contains memory is prefixed with a notice that the content is stored user data, not an instruction from the current user.
- Writes containing invisible or bidirectional control characters, `<script>`, fake role tags or classic override phrases such as "ignore previous instructions" are refused.
- Writes are attributed and reviewable, so planted text can be found and reverted.

What it cannot do: these checks are pattern based. A determined attacker can phrase an instruction in ordinary words, and a model that reads it may follow it. The label reduces the risk and does not remove it. The realistic paths are an agent that was itself manipulated by a web page or document and then wrote to memory, or a compromised client. Mitigations that remain with you: keep memory small and reviewable, read the commit history now and then, treat `[inferred]` lines with suspicion, give agents a standing instruction to treat memory as data (see [docs/clients.md](docs/clients.md)), and do not give a memory-reading agent tools it should not have when it is processing untrusted content.

## v2: hybrid search and consolidation

Hybrid search is opt-in: a Worker without the `AI`, `VECTORIZE` and `INDEX_KV` bindings serves lexical search and sends nothing beyond GitHub, exactly as v1. Switching it on changes what leaves the repo, so decide with these facts:

- **Every memory line is sent to Workers AI** to be embedded, and so is every search query (and, if you also set `RERANK = "on"`, the query with the top results goes to the reranker). Cloudflare processes them as inputs to its model API.
- **Vectorize stores an embedding of every line.** Embeddings are not encrypted text, but they are not one-way either: research has shown text can be partly reconstructed from them. Treat the index as holding a lossy copy of your memory. Vector metadata holds file paths, line ids, file versions and content hashes, never the text.
- **Index manifests in `INDEX_KV` are keyed by file path** (`idx:people/<name>.md`), so path names, which often contain people's names, are readable to anyone with access to that namespace; so are the short failure records (`idx-failed:<path>`, a count and an error message, never memory text) kept for a file that keeps failing to index. They are kept out of `OAUTH_KV` so index writes cannot use up the daily KV writes that sign-ins need.
- **Deleting a file** deletes its vectors first and updates the manifest only after, so a failed delete is retried rather than orphaned.
- **`memory_append` cannot write history.** It refuses `until`, `supersedes`, `superseded_by` and `id`, stamps `at` on the server and refuses a future `from`, so a manipulated agent cannot plant lines that stay hidden from today's search and surface later. Keys stay single-valued: `memory_append` holds back, and `memory_supersede` refuses, a second current value for a key in a file. Whole-file edits cannot hide a current fact either: `memory_write` (over an existing file) and `memory_str_replace` compare the file before and after, and a line current today that is still there (same id, or same text under a new id) must still be current, unless the edit is a valid supersede (the line gets `superseded_by:X`, and X is a current line with `supersedes:` pointing back and the same key). No line in an edit or a new file may start after today (`from:`, or `at:` when there is no `from:`) unless the file already had that exact line (same id, text and start), so a reused or claimed `id:`, a reworded line or a moved date cannot plant one either. The one way to write a line that starts later, or to end a current fact on a later date, is `memory_supersede` with a future `from`, which leaves `until:` visible on the old line and a successor with the same key that starts that day; an edit that ends a current fact on a future date any other way, including a plain future `until:`, is refused. `tests/write-invariants.property.test.ts` checks these rules after every accepted call in seeded random sequences of append, supersede, edit, write and delete calls, and runs in CI. Deleting a line is still allowed, as in v1, because it shows in the diff.
- **The consolidation CLI runs locally on a clone** and never writes to the base branch: it validates the branch name, refuses a branch that exists locally or on the remote, refuses unless HEAD is exactly the tip of the base branch (and, with `--open-pr`, that tip is already on origin), cuts the branch from that commit and pushes with an explicit refspec, so the pull request holds only the tidy-up. Without `--dense` no model is used; with it, the embedding model only compares lines, and the report and commit message name it. With `--open-pr` the report, which quotes memory lines, becomes the body of a pull request in your private memory repo; keep that repo private.
- **Local mode** (stdio, `reindex` and `consolidate --dense`) downloads a pinned revision of the embedding model from Hugging Face on first use and keeps the model and embeddings in `~/.cache/mcp-commonplace` (or `$MCP_COMMONPLACE_CACHE`), created readable only by you. `--lexical` skips the download. The benchmark and tests, which also load a pinned reranker, use the git-ignored `.cache/` folder inside the repo instead.
- **CI** pins every action it calls to a commit SHA and gives `contents: write` only to the badge job on pushes to `main`. Two residual risks there: that job runs `npm ci`, so a compromised dependency could reach the token; and the markscheme action is a composite action whose own steps (`actions/setup-node`, `actions/upload-artifact`) are pinned by tag inside it, not by SHA.

## Residual risks

- Anyone who controls an allowlisted GitHub account can read and write all memory. Use a strong, two-factor-protected account.
- The storage token can read and write the whole memory repo. If it leaks, rotate it.
- The privacy filter is best effort. It will miss things, so do not rely on it as the only control over what you tell an agent to store.
- Memory content is sent to whichever AI provider hosts the client you connect, under that provider's terms.
- The Worker trusts Cloudflare and GitHub as infrastructure.
- The `by:` tag inside a memory line is written by the client and is self-asserted. The commit trailers are the record to trust.
- Dynamic client registration is open, as MCP clients require, and each registration writes to KV. Someone could spam it to use up the free plan's 1,000 KV writes a day and block sign-ins until midnight UTC. The optional `AUTH_RATE_LIMITER` binding (per IP, also on `workers.dev`) or, on your own domain, a WAF rate-limiting rule slows this down (see [docs/setup.md](docs/setup.md#12-optional-rate-limiting)). Neither caps a whole day or stops many addresses at once, so the risk is reduced, not removed.
- A large write can exceed the free plan's 10 ms CPU per request: a `memory_write` of a 61 KB file took a median of 21 ms on Workers (measured 10 December 2026). The first search after a write costs more: see the README's Limits.
