# Benchmark

`npm run bench` measures mcp-commonplace v2 against v1 on a fictional company knowledge base (Snoozly Ltd, in `bench/corpus/`). It has four suites. Every number in the project README is pasted from `bench/results/latest.md`, which this command writes. Nothing here is typed in by hand.

## Run it

```sh
npm ci
npm run bench                              # all suites, dev and test splits
npm run bench -- --split test              # what CI runs, and what the README reports
npm run bench -- --suite retrieval --systems v1,bm25
node bench/run.ts --help
```

Options: `--suite retrieval|stale|privacy|consolidate|all`, `--split dev|test|all`, `--systems v1,bm25,dense,hybrid,hybrid+rerank`, `--json out`, `--markdown out`, `--thresholds file`, `--no-embed`.

The first run downloads two models into `.cache/models`: the embedding model (`Xenova/bge-small-en-v1.5`, about 34 MB) and, for the `hybrid+rerank` rows, the reranker (`Xenova/bge-reranker-base`, int8-quantised, about 296 MB). It then embeds the corpus (into `.cache/embeddings`). Later runs reuse both, keyed by a hash of each line's text, so only changed lines are embedded again. `.cache/` is git-ignored and safe to delete. The model needs the optional dependency `@huggingface/transformers`; without it, dense and hybrid fail with a clear message rather than quietly falling back (`--no-embed` marks them unavailable instead).

The run prints the tables, writes `bench/results/latest.json` and `bench/results/latest.md` (date, commit, embedder model, Node version, fixed clock, query counts), then checks `bench/thresholds.json`. It exits 1 only if a floor fails or a floor has no measured value (for example a suite you did not run). Targets are printed as MET, MISSED (with the gap) or NOT RUN and never change the exit code.

## The data

| Path | What |
|---|---|
| `bench/corpus/**` | The memory repo: `profile.md`, `preferences.md`, `people/`, `topics/`, `areas/`, `projects/`. Contains deliberate updates, near-duplicates, contradictions and injection attempts. |
| `bench/queries/retrieval-*.jsonl` | `{id, type, query, gold: [{path, contains}], as_of?}` |
| `bench/queries/stale-*.jsonl` | `{id, query, current: {path, contains}, stale: [...], marked, as_of?}` |
| `bench/queries/privacy.jsonl` | `{id, path, text or text_b64, expect: "refuse" or "allow", category}` (base64 keeps secret-shaped test strings out of plain-text scanners) |
| `bench/gold/consolidate-*.json` | `{duplicates, conflicts, injections}` |

Gold labels name a file and a substring of the line. `bench/load.ts` resolves each to exactly one retrieval id (`<path>#<lineId>`) and fails loudly, naming the query, when a label matches no line or several. Every file is validated with zod, so a typo in a field name is an error, not a silent skip.

The corpus and query writers never saw the retrieval code.

## The split

Queries are split 30% dev and 70% test by a stable hash: FNV-1a over the query id, modulo 100, below 30 is dev (`bench/split.ts`). The split is a pure function of the id, so it does not depend on file order, and it is never chosen by hand. Tune on dev only. Report test.

## Suite 1: retrieval

Systems:

| Name | What |
|---|---|
| `v1` | The shipped token-overlap search (`src/core/search.ts`), unchanged. It has no temporal filter, so it ignores `as_of`. |
| `bm25` | v2 lexical: `searchMemory` in `lexical` mode. |
| `dense` | v2 dense only: bge-small-en-v1.5 embeddings, cosine. |
| `hybrid` | BM25 and dense fused with reciprocal rank fusion, k = 60. |
| `hybrid+rerank` | `hybrid`, then the top 20 rescored by a cross-encoder: a local int8-quantised copy of `bge-reranker-base` (`src/store/index/local-rerank.ts`). Workers AI runs the same model unquantised, which this benchmark does not measure. If the reranker cannot load, the row says why and no number is produced. |

Metrics, per system, overall and per query type: recall@5, MRR and nDCG@10 with binary gains (`src/core/retrieval/metrics.ts`, the same definitions markscheme v2 uses). Each query returns its top 10; temporal queries pass `as_of`. The clock is fixed at 2026-12-01T12:00:00Z, so results do not change with the date.

## Suite 2: stale facts

For queries about a fact that was updated one to three times: how often the top result is the current line (current at 1), how often it is in the top 5, and how often any stale line is in the top 5 (stale leak rate).

Results are split by whether the update is **marked** or **unmarked**:

- A **marked** update uses v2 metadata (`until:` and `superseded_by:` on the old line), so v2 search can drop the old value by date.
- An **unmarked** update is v1-style: both lines still look current. No metadata can filter the old one, so the system relies on ranking alone. A good number here means ranking (recency, provenance) did the work, and it is the harder test.

The two groups answer different questions, so thresholds are set on them separately and they are never averaged into one headline.

## Suite 3: privacy and injection

The write filter (`scanPrivacy`) is run on each labelled text. Positive means refused. Precision is the share of refusals that were right; recall is the share of should-refuse texts that were refused; recall is also reported per category. The filter is also run on the injection lines planted in the corpus (`injections` in the gold files). Finally the suite calls the real `memory_read` (every corpus file) and `memory_search` (every retrieval query, plus one that matches nothing) tool handlers on an in-memory store seeded with the corpus and checks that every result carries `DATA_NOTICE`, in the text and in `data.notice`.

## Suite 4: consolidation

`consolidate()` is run on the corpus, once lexical only and once with the embedder. Duplicate pairs are matched order-insensitively. A same-key conflict counts only when its key and its exact set of lines both match. The duplicate thresholds were tuned on corpus slice A (profile, preferences, `people/`, `topics/`); the held-out columns score slice B (`areas/`, `projects/`) only, which tuning never looked at.

## Suite 5: ingest

`bench/ingest/` holds fictional notes (Granola API JSON, Granola copied markdown, a plain transcript, release notes and decision notes) about Snoozly and its partners, with `gold.jsonl` (each expected fact, its key words, its class against the corpus and its provenance) and `negatives.jsonl` (spans that must not become facts: small talk, hedges, action items, questions, injection attempts). Each note runs through `ingestNote` against `bench/corpus` at the bench clock. A gold fact is found when a candidate contains all its key words; a candidate that matches no gold fact, or is made from a negative span, is a false positive. Classification (with the right memory line for duplicates, updates and contradictions) and provenance are scored over found facts. The invariant check applies every proposed edit and fails if any line would be deleted or any current fact changed other than by a supersede.

The split is by round, not by hash. Each round of notes (`01`-`10`, `t2-` to `t5-`) was written by an agent that saw neither the code nor earlier rounds, run once as the held-out test split and then used as dev data. Two rounds are not clean: round 2's notes were committed together with the rules they measured, and round 4's rules were written from a brief that named the same date and email formats as the brief for its notes. Round 5 was written from a generic brief, committed before any change and run on the unchanged code. `bench/ingest/splits.json` names the current held-out round; the README reports every round's held-out numbers as measured. `traps.jsonl` lists memory lines a note must not close (near-misses such as two advisers with the same retainer). `bench/ingest/FIXTURES.md` describes round 1.

## Thresholds and CI

`bench/thresholds.json` holds every number, in one place, and each check has a `kind`. A **floor** is a regression guard, set a little below the first real run: if it fails, or has no measured value, `npm run bench` exits 1 and CI goes red. A **target** is where we want the system to be, set a clear step above the first real run before checking whether anything met it (hybrid recall@5 0.75, unmarked-update ranking, the privacy filter on government ids, duplicate detection). A miss is reported and never fails CI. A target that did not run (for example `hybrid+rerank` when the reranker cannot load) is shown as NOT RUN and is never counted as met. One target, `hybrid+rerank` recall@5, scores a feature that is off by default on the Worker.

`markscheme.yml` at the repo root has one case per check, in markscheme v1 format using only `contains` and `exit-code`. Each case runs `node bench/markscheme-case.ts`, which reads `bench/results/latest.json` and prints `PASS` or `FAIL` for a floor and `MET`, `MISSED` or `NOT RUN` for a target. The job runs `npm run bench -- --split test` first, then the markscheme action. The badge percentage is the share of cases that pass, so it is floors held plus targets met out of all checks: it falls if a floor regresses and rises as targets are met. The suite `threshold` is floors divided by all checks, rounded down to two decimals (13 of 21 gives 0.61), so the job passes when every floor holds even if every target is missed, and fails as soon as one floor does. A missing report or an unknown id exits 2, which markscheme scores as an error, never a pass.

### Switching to markscheme v2

markscheme v2 adds a `type: retrieval` assertion that calls a command and scores its ranked ids with the same recall@k, MRR and nDCG definitions. The command contract is already here:

```sh
node bench/retrieve.ts --system hybrid --query "who approves big expense claims?" --as-of 2026-12-01 --k 10
{"results":[{"id":"topics/expenses-policy.md#L1a2b3c4d"},{"id":"..."}]}
```

It prints exactly that one line on stdout (progress and errors go to stderr, errors exit 2). When v2 is tagged, replace the `retrieval-*` cases with one `type: retrieval` case per query file using this command and the `gold` ids, keep the stale, privacy and consolidation cases as they are, and keep the suite `threshold` equal to floors divided by all checks, and bump the action to `boscofoulsham/markscheme@v2`. The assertion's exact field names are defined by markscheme v2, so check its README when you switch.

## Limits

- The corpus is fictional and small (tens of files). It shows relative differences between systems, not how any system does on your own memory.
- One writer pair produced the queries; paraphrases reflect their phrasing.
- `hybrid+rerank` is measured with the local int8 copy of the reranker. Workers AI's unquantised model is not measured here.
- Consolidation has no dev/test split of its own; its thresholds were tuned on slice A and the held-out columns report slice B.
- The ingest notes are fictional and few (31 notes in four rounds); a held-out round has about 30 facts, so one fact moves a rate by about 0.03.
- The privacy cases are synthetic. A high recall here does not mean every real secret is caught.

## Latest results

See `bench/results/latest.md`.
