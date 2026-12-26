# Resume point: v3

For a new chat picking this up, in any AI app. Contracts: [docs/v3-contracts.md](docs/v3-contracts.md). Last updated 26 December 2026, 16:50 UTC.

## State
- **Live server:** `main` at 8b47f3e: v2, live runs, documents, setup scripts. Every push to `main` deploys by itself (Workers Builds, `npm run deploy:live`). The run and document tools have not been called on the live server yet. Search is keywords only. Binary files answer NOT_CONFIGURED because R2 is not enabled.
- **Rollback:** proved by going from v2 to v1 and back.
- **In fix and review, on branches of the same name:** `v3-brief` (last fix: put a replacement line back under the right label), `v3-save` (three medium findings, contains `v3-brief`), `v3-retrieval` (removing wording-based folding, then merging `v3-brief`).
- **`v3-evals` (local):** scorers for the held-out set and the v2 baseline, in progress.
- **Backup:** branch `backup/pre-v3-2026-12-26` in the private memory repo.

## Next, in order
1. When a branch passes a fresh review with no high or medium finding and CI is green, push it to `main` and check the build and the live tools. Order: brief, retrieval, saving.
2. Create the free Vectorize index and KV namespace for search by meaning, and set the build variables.
3. Call the run, document, brief and save tools on the live server from a fresh session, and check CPU use.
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
