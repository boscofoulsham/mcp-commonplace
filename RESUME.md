# Resume point: v3

For a new chat picking this up, in any AI app. Contracts: [docs/v3-contracts.md](docs/v3-contracts.md). Last updated 26 December 2026, 19:30 UTC.

## State
- **Live server:** `main` at 6df3a4c: v2, live runs, documents, setup scripts, `memory_brief`. Heavy work runs in the Durable Object `MEMORY_ENGINE` on the free plan, switched on by the variable `USE_MEMORY_ENGINE=on`. Every push to `main` deploys by itself. Search is keywords only. Binary files answer NOT_CONFIGURED because R2 is not enabled.
- **Live test, 19:06 UTC:** 8 of 8 briefs and 10 calls at once worked.
- **Rollback:** version `f947ee94-14b9-4bc9-a839-8b5d8d04a91e` (code of efba75d plus an empty class), proved both ways. Cloudflare refuses versions older than that one, because they lack the class.
- **`v3-engine` (2ec4c32), in review:** clear errors when the object dies mid-call, safer first deploys, docs. Contains `main`.
- **`v3-save` (3a0f8ab):** search upgrades, session saving, undo, nightly tidy. Reviewed; `main` is being merged into it. Contains `v3-brief` and `v3-retrieval`.
- **`v3-evals` (local):** scorers for the held-out set and the v2 baseline.

## Next, in order
1. `v3-engine` passes review with CI green: push to `main`, check the live tools.
2. Merge it into `v3-save`, fresh review, CI, push to `main`, test saving and undo live. The GitHub GraphQL folder lookup has never run against real GitHub: check it first, rollback ready.
3. Create the free Vectorize index and KV namespace for search by meaning, and set the build variables.
4. Run the held-out set once on the final code and report before and after, with tokens.
5. Whole-system review, version 3.0.0.

Build `main` from `origin/main` and the slice branches, not from `claude/loving-hypatia-85naas`: that branch's history holds a temporary bundle commit.

## Rules that are easy to miss
- No Cloudflare API token from the owner: use the Cloudflare connector, or Workers Builds.
- The server closes a memory line only when the caller names it (contract D). Do not go back to wording rules.
- Search never hides or demotes a line because of its wording. The only fold is two current lines with the same `key:` in the same file.
- Only indented text and sub-items belong to a bullet (`itemEnd`). Unindented text may be a label for the next group.
- Do not tune anything on the test split of the evaluation set.

## Known limits, setup scripts (LOW, from review)
- `setup.sh` does not remember `--no-runs`: pass it again on a re-run, or it creates a D1 database.
- Changing `--client-id` on a re-run keeps the old client secret: add `--reset-secrets`.
