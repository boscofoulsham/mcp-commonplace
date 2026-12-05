# Security

## Supported versions

This is a young project. Only the latest release on `main` receives security fixes.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting: on the repository, open the Security tab and choose "Report a vulnerability". I aim to acknowledge within a few days. Please include steps to reproduce and the version or commit.

## What this protects

A deployment holds your personal memory in a private GitHub repo, a storage token for that repo and a small amount of OAuth state in Cloudflare KV. The main assets are the memory contents and the ability to write to them. The server is built for one person (or a very small allowlist), not as a multi-tenant service.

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

## Residual risks

- Anyone who controls an allowlisted GitHub account can read and write all memory. Use a strong, two-factor-protected account.
- The storage token can read and write the whole memory repo. If it leaks, rotate it.
- The privacy filter is best effort. It will miss things, so do not rely on it as the only control over what you tell an agent to store.
- Memory content is sent to whichever AI provider hosts the client you connect, under that provider's terms.
- The Worker trusts Cloudflare and GitHub as infrastructure.
- The `by:` tag inside a memory line is written by the client and is self-asserted. The commit trailers are the record to trust.
- Dynamic client registration is open, as MCP clients require, and each registration writes to KV. Someone could spam it to use up the free plan's 1,000 KV writes a day and block sign-ins until midnight UTC. A Cloudflare rate-limiting rule on `/oauth/register` (see [docs/setup.md](docs/setup.md)) closes this.
- Scanning a full 64 KB write can take more CPU than the free plan's 10 ms per request. Normal appends of a few lines take well under 1 ms; very large rewrites may need the paid plan.
