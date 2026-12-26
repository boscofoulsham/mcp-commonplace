# Resume point: v3

For a new chat picking this up, in any AI app. Contracts: [docs/v3-contracts.md](docs/v3-contracts.md).

## Done
- Memory repo backed up (branch `backup/pre-v3-2026-12-26` in the private memory repo).

## Next, in order
1. v2 live: deploy through Cloudflare Workers Builds (`npm run deploy:live`), prove v1 tools and rollback.
2. Live run state and `memory_brief`.
3. Retrieval: paraphrases, unmarked stale facts.
4. Session saving and nightly tidy.
5. Documents and files (PR 15).
6. Setup for every client, and a second instance.

## Rules that are easy to miss
- No Cloudflare API token from the owner: use the Cloudflare connector, or Workers Builds.
- Do not connect Workers Builds until `deploy:live` is on `main`: the tracked `wrangler.toml` holds placeholders.
