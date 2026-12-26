# Benchmark

`npm run bench` measures mcp-commonplace v2 against v1 on a fictional company knowledge base (Snoozly Ltd, in `bench/corpus/`). It has five suites. Every benchmark number in the project README is pasted from `bench/results/latest.md`, which this command writes, and a test checks the README retrieval table against it; the stale table and prose figures are checked by hand. Other figures (model sizes, quotas, CPU time) come from the sources named beside them.

## Run it

```sh
npm ci
npm run bench                              # all suites, dev and test splits
npm run bench -- --split test              # what CI runs, and what the README reports
npm run bench -- --suite retrieval --systems v1,bm25
node bench/run.ts --help
```

Options: `--suite retrieval|stale|updates|privacy|consolidate|documents|all`, `--split dev|test|all`, `--systems v1,bm25,dense,hybrid,hybrid+rerank`, `--json out`, `--markdown out`, `--thresholds file`, `--no-embed`.

The first run downloads two models into `.cache/models`: the embedding model (`Xenova/bge-small-en-v1.5`, about 34 MB) and, for the `hybrid+rerank` rows, the reranker (`Xenova/bge-reranker-base`, int8-quantised, about 296 MB). It then embeds the corpus (into `.cache/embeddings`). Later runs reuse both, keyed by a hash of each line's text, so only changed lines are embedded again. `.cache/` is git-ignored and safe to delete. The model needs the optional dependency `@huggingface/transformers`; without it, dense and hybrid fail with a clear message rather than quietly falling back (`--no-embed` marks them unavailable instead).

The run prints the tables, writes `bench/results/latest.json` and `bench/results/latest.md` (date, commit, embedder model, Node version, fixed clock, query counts), then checks `bench/thresholds.json`. It exits 1 only if a floor fails or a floor has no measured value (for example a suite you did not run). Targets are printed as MET, MISSED (with the gap) or NOT RUN and never change the exit code.

## The data

| Path | What |
|---|---|
| `bench/corpus/**` | The memory repo: `profile.md`, `preferences.md`, `people/`, `topics/`, `areas/`, `projects/`. Contains deliberate updates, near-duplicates, contradictions and injection attempts. |
| `bench/queries/retrieval-*.jsonl` | `{id, type, query, gold: [{path, contains}], as_of?}` |
| `bench/queries/stale-*.jsonl` | `{id, query, current: {path, contains}, stale: [...], marked, as_of?}` |
| `bench/queries/privacy.jsonl` | `{id, path, text or text_b64, expect: "refuse" or "allow", category}` (base64 keeps secret-shaped test strings out of plain-text scanners) |
| `bench/queries/also.jsonl` | `{id, also: [...], blind}`: other phrasings of the retrieval queries, as a calling agent would send. `blind: true` means written without seeing the labels. |
| `bench/queries/update-pairs.jsonl` | `{id, kind, older, newer, update}`: pairs of lines that are, or only look like, a new value for the same fact |
| `bench/gold/consolidate-*.json` | `{duplicates, conflicts, injections}` |

Gold labels name a file and a substring of the line. `bench/load.ts` resolves each to exactly one retrieval id (`<path>#<lineId>`) and fails loudly, naming the query, when a label matches no line or several. Every file is validated with zod, so a typo in a field name is an error, not a silent skip.

The corpus and query writers never saw the retrieval code. The two v3 files (`also.jsonl`, `update-pairs.jsonl`) were written by the author of the v3 retrieval code: see the caveats in [docs/retrieval-v3.md](../docs/retrieval-v3.md).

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
| `hybrid+rerank` | `hybrid`, then the top 20 rescored by a cross-encoder: a local int8-quantised copy of `bge-reranker-base` (`src/store/index/local-rerank.ts`). Workers AI runs the same model unquantised; the live check (`scripts/live-check/run.ts`) measured it on the test split at the same recall@5 (0.802) and MRR 0.711. If the reranker cannot load, the row says why and no number is produced. |
| `v3-lexical`, `v3-hybrid`, `v3-hybrid+rerank` | What `memory_search` runs now: score fusion, the file description in the embedded text, similar lines naming each other, rerank blended. The rows above keep the v2 pipeline and the v2 embedded text, so they stay comparable. |
| `v3-lexical+also`, `v3-hybrid+also` | The same with the phrasings of `also.jsonl`. |

Metrics, per system, overall and per query type: recall@5, MRR and nDCG@10 with binary gains (`src/core/retrieval/metrics.ts`, the same definitions markscheme v2 uses). Each query returns its top 10; temporal queries pass `as_of`. The clock is fixed at 2026-12-01T12:00:00Z, so results do not change with the date.

## Suite 2: stale facts

For queries about a fact that was updated one to three times: how often the top result is the current line (current at 1), how often it is in the top 5, and how often any stale line is in the top 5 (stale leak rate).

Results are split by whether the update is **marked** or **unmarked**:

- A **marked** update uses v2 metadata (`until:` and `superseded_by:` on the old line), so v2 search can drop the old value by date.
- An **unmarked** update is v1-style: both lines still look current. No metadata can filter the old one, so the system relies on ranking alone. A good number here means ranking (recency, provenance) did the work, and it is the harder test.

The two groups answer different questions, so thresholds are set on them separately and they are never averaged into one headline.

For the v3 systems the suite also reports how often the stale line was shown under a newer one with the same key ("stale shown under the newer line", the only case in which search folds) and how often the current line was itself folded away, which would be a mistake. "Stale in top 5 without a note" counts old values that stand as results of their own and name no newer line to compare with.

## Suite 3: privacy and injection

The write filter (`scanPrivacy`) is run on each labelled text. Positive means refused. Precision is the share of refusals that were right; recall is the share of should-refuse texts that were refused; recall is also reported per category. The filter is also run on the injection lines planted in the corpus (`injections` in the gold files). Finally the suite calls the real `memory_read` (every corpus file) and `memory_search` (every retrieval query, plus one that matches nothing) tool handlers on an in-memory store seeded with the corpus and checks that every result carries `DATA_NOTICE`, in the text and in `data.notice`.

## Suite 4: consolidation

`consolidate()` is run on the corpus, once lexical only and once with the embedder. Duplicate pairs are matched order-insensitively. A same-key conflict counts only when its key and its exact set of lines both match. The duplicate thresholds were tuned on corpus slice A (profile, preferences, `people/`, `topics/`); the held-out columns score slice B (`areas/`, `projects/`) only, which tuning never looked at.

## Suite 5: documents

Saved documents (`memory_save_document`) are searched with memory facts, and a long transcript has hundreds of passages on the same topics as the facts. This suite checks they do not crowd the facts out. `bench/documents.ts` generates three long documents (about 150 KB each, so several parts) on the corpus's own topics, laid out exactly as the tool stores them, each with four planted statements found nowhere else. Then, with lexical search (what a Worker without the AI bindings serves, and the only mode that needs no model) and, when the run has the embedding model, with hybrid search too:

- **Fact retention**: the retrieval queries' recall@5 with the documents saved, as a share of recall@5 without them.
- **Questions about a document** (`bench/queries/documents.jsonl`, `d-` ids): is the right document in the top 5?
- **Topic questions** (`t-` ids): a memory file answers them while the documents talk about the topic at length. Is a line of that file in the top 5?

Each is measured with `memory_search`'s cap of 3 hits per document and without it. A local run on 13 December 2026 (`node bench/run.ts --suite documents --split all --no-embed`):

3 long synthetic documents (16 files) on the corpus's own topics are added to the snapshot. Lexical search, as a Worker without the AI bindings serves it. "Capped" is memory_search as shipped (at most 3 hits per document); "uncapped" is the same search without the cap.

| Split | Queries | Fact recall@5 alone | With documents, capped | With documents, uncapped | Kept, capped | Kept, uncapped |
| --- | --- | --- | --- | --- | --- | --- |
| dev | 36 | 0.528 | 0.500 | 0.500 | 0.947 | 0.947 |
| test | 81 | 0.660 | 0.642 | 0.642 | 0.972 | 0.972 |

Questions about a document (12): recall@5 0.000 without the documents, 1.000 with them capped, 1.000 uncapped.

Topic questions a memory file answers while the documents discuss the same topic (12): recall@5 1.000 without the documents, 0.833 with them capped, 0.500 uncapped. Missed when capped: t-007, t-012.

The cap is what keeps topic facts visible: 0.833 with it, 0.500 without. Two topic questions (t-007, Wellway buyer feedback; t-012, Sleep Coach clinical sign-off) still lose their fact to a document.

The hybrid rows need the embedding model, which this local run could not download (`--no-embed`). CI's Benchmark job has it; its log for commit 0e6940e (13 December 2026, test split) gave:

| Split | Queries | Fact recall@5 alone | With documents, capped | With documents, uncapped | Kept, capped | Kept, uncapped |
| --- | --- | --- | --- | --- | --- | --- |
| test | 81 | 0.667 | 0.722 | 0.698 | 1.083 | 1.046 |

Questions about a document (12): recall@5 0.000 without the documents, 0.833 with them capped, 0.917 uncapped. Missed when capped: d-010, d-012.

Topic questions a memory file answers while the documents discuss the same topic (12): recall@5 1.000 without the documents, 1.000 with them capped, 0.500 uncapped.

With hybrid search, fact recall went up with the documents saved (0.667 to 0.722, four or five queries). Nothing in the documents answers those queries: their vectors take dense candidate slots, which changes how reciprocal rank fusion orders the rest. Read it as "no loss", not as a gain. The cap costs one document question with hybrid (0.917 to 0.833) and keeps every topic fact (1.000 against 0.500).

The documents are generated from a handful of sentences per topic, varied by speaker, opener and closing phrase; real transcripts are more varied, so treat these as a regression guard, not a forecast.

## Suite 6: similar lines

Scores the check behind `compare_with` and `possible_updates` on the labelled pairs, then runs it on every current line of the corpus. A noted pair hides nothing: both lines stay in their places and name each other, so a false alarm costs the reader a comparison. Precision is low on purpose and has no floor. Lines folded because they share a key in one file are counted apart.

## Thresholds and CI

`bench/thresholds.json` holds every number, in one place, and each check has a `kind`. A **floor** is a regression guard, set a little below the first real run: if it fails, or has no measured value, `npm run bench` exits 1 and CI goes red. A **target** is where we want the system to be, set a clear step above the first real run before checking whether anything met it (hybrid recall@5 0.75, hybrid MRR 0.70, unmarked current-at-1 0.70, unmarked leak at most 0.50, privacy recall 0.90, government-id recall 0.90, duplicate recall 0.50). The eighth, hybrid+rerank recall@5, was not: it was first set at 0.75, below the 0.802 measured in the same commit, so it was met from the start and padded the badge. A review caught it and it was raised to 0.90. A miss is reported and never fails CI. A target that did not run (for example `hybrid+rerank` when the reranker cannot load) is shown as NOT RUN and is never counted as met.

`markscheme.yml` at the repo root has one case per check, in markscheme v1 format using only `contains` and `exit-code`. Each case runs `node bench/markscheme-case.ts`, which reads `bench/results/latest.json` and prints `PASS` or `FAIL` for a floor and `MET`, `MISSED` or `NOT RUN` for a target. The job runs `npm run bench -- --split test` first, then the markscheme action. The badge percentage is the share of cases that pass, so it is floors held plus targets met out of all checks: it falls if a floor regresses and rises as targets are met. The suite `threshold` is floors divided by all checks, rounded down to two decimals (19 of 27 gives 0.70), so the job passes when every floor holds even if every target is missed. A failed floor fails CI because `npm run bench` exits 1 before markscheme runs; the threshold alone guarantees this only while no target is met. A missing report or an unknown id exits 2, which markscheme scores as an error, never a pass.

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
- The live check's write step was rerun on its own (`--write-only`) because the first, uncommitted version of the script waited only 2 minutes, less than Vectorize took; the script now waits up to 10 minutes.
- `hybrid+rerank` is measured with the local int8 copy of the reranker. Workers AI's unquantised model was measured once, on the test split only, by the live check (bench/results/live-check.json); the dev split, where the decision to leave rerank off was made, was not run live.
- Consolidation has no dev/test split of its own; its thresholds were tuned on slice A and the held-out columns report slice B.
- The privacy cases are synthetic. A high recall here does not mean every real secret is caught.
- The documents suite runs lexical search only, and its numbers are not in `bench/results/latest.json` or `latest.md` yet: those come from a full run with the models, which needs network access the run that added the suite did not have. CI's Benchmark job runs the suite, with its floors, on every pull request.

## Latest results

See `bench/results/latest.md`.
