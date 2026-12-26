# Resume point: v3

For a new chat picking this up, in any AI app. Contracts: [docs/v3-contracts.md](docs/v3-contracts.md). Last updated 26 December 2026, 15:35 UTC.

## State
- **Live server:** still v1. Nothing from v2 or v3 is deployed.
- **`main`:** v2 plus `npm run deploy:live` ([docs/deploy.md](docs/deploy.md)) and a fix for v2 crashing on start in workerd. The deploy step has only run against a fake Cloudflare.
- **`claude/loving-hypatia-85naas`:** `main` plus live runs, documents and files (PR 15), setup scripts (all three passed review) and the held-out evaluation set. No system has been scored on the evaluation set.
- **Still in build and review:** `memory_brief`, retrieval, session saving. They are on local branches (`v3-brief`, `v3-retrieval`, `v3-save`) until they pass.
- **Backup:** branch `backup/pre-v3-2026-12-26` in the private memory repo.

## Next, in order
1. Owner connects Workers Builds (deploy command `npm run deploy:live`). Deploy v2, test every v1 tool, prove the rollback.
2. Create the D1 database and set `RUNS_DB_ID`, then merge live runs and `memory_brief` to `main`.
3. Merge retrieval, session saving, documents and files, and setup as each passes review.
4. Run the held-out set once on the final code and report before and after.
5. Whole-system review, version 3.0.0.

## Rules that are easy to miss
- No Cloudflare API token from the owner: use the Cloudflare connector, or Workers Builds.
- The server closes a memory line only when the caller names it (contract D). Do not go back to wording rules.
- Do not tune anything on the test split of the evaluation set.

## Known limits, setup scripts (LOW, from review)
- `setup.sh` does not remember `--no-runs`: pass it again on a re-run, or it creates a D1 database.
- Changing `--client-id` on a re-run keeps the old client secret: add `--reset-secrets`.
