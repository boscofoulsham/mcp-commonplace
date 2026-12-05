# Contributing

Bug reports and small pull requests are welcome. For anything larger, open an issue first so we can agree the approach.

- Node 22.18 or later. `npm ci`, then `npm run check` (typecheck, lint, tests) must pass.
- `npm run build:check` bundles the Worker without a Cloudflare account.
- Add or update tests with every behaviour change. Tests run in plain Node; no account or network is needed.
- Docs are British English and must not contain the em dash character (CI checks this).
- Never commit real personal data, tokens or `wrangler.local.toml`. Examples use fictional people and projects.
- Security issues: do not open a public issue. Use private vulnerability reporting as described in [SECURITY.md](SECURITY.md).

By contributing you agree your work is released under the [MIT licence](LICENSE).
