# Resume point: v3

For a new chat picking this up, in any AI app. Contracts: [docs/v3-contracts.md](docs/v3-contracts.md). Last updated 26 December 2026.

## State
- **Live server:** v3, deployed by Cloudflare from every push to `main` ([docs/deploy.md](docs/deploy.md)). Live runs, `memory_brief`, session saving with undo, the nightly tidy, documents and search by meaning are on.
- **Off:** uploads of binary files. They need R2, which asks for a payment card. Documents saved as text work.
- **Evaluation:** the held-out set has been run once on the release ([results](bench/v3/results/v3-agents.md)). Do not tune on its test split.

## Not done
- Sign-in and use from ChatGPT, Codex, Gemini and Grok has been tested against protocol clients and fakes, not in the real apps.
- The second-instance script has only run against fakes.
- One brief does not yet match a brief written by hand (68% against 93% of the checklist, without tools).

## Rules that are easy to miss
- The server closes a memory line only when the caller names it (contract D). Do not go back to wording rules.
- Before a change to the live server, back up the memory repo and know the version to roll back to.

## Known limits, setup scripts
- `setup.sh` does not remember `--no-runs`: pass it again on a re-run, or it creates a D1 database.
- Changing `--client-id` on a re-run keeps the old client secret: add `--reset-secrets`.
