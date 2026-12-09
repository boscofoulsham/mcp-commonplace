# Benchmark results

- Date: 2026-12-09T14:10:07.853Z
- Commit: 9a6611fd2cedac8b87373770bbc90fecf6b6d334
- Embedder: Xenova/bge-small-en-v1.5
- Reranker: Xenova/bge-reranker-base (int8-quantised q8 weights; Workers AI runs the model unquantised)
- Node: v22.23.5
- Clock: 2026-12-01T12:00:00.000Z
- Corpus: 41 files, 515 searchable lines
- Split: 30% dev, 70% test, by a stable hash of the query id (never chosen by hand). Reported: dev, test.

## Suite 1: retrieval

### dev split (36 queries)

| System | Queries | recall@5 | MRR | nDCG@10 |
| --- | --- | --- | --- | --- |
| v1 | 36 | 0.389 | 0.319 | 0.347 |
| bm25 | 36 | 0.528 | 0.439 | 0.479 |
| dense | 36 | 0.639 | 0.454 | 0.512 |
| hybrid | 36 | 0.583 | 0.538 | 0.570 |
| hybrid+rerank | 36 | 0.639 | 0.494 | 0.567 |

By query type (dev):

| Type | System | Queries | recall@5 | MRR | nDCG@10 |
| --- | --- | --- | --- | --- | --- |
| alias | v1 | 4 | 0.625 | 0.458 | 0.436 |
| alias | bm25 | 4 | 1.000 | 0.708 | 0.752 |
| alias | dense | 4 | 0.625 | 0.458 | 0.491 |
| alias | hybrid | 4 | 0.750 | 0.750 | 0.730 |
| alias | hybrid+rerank | 4 | 0.875 | 0.313 | 0.483 |
| entity | v1 | 2 | 0.500 | 0.238 | 0.417 |
| entity | bm25 | 2 | 0.500 | 0.550 | 0.645 |
| entity | dense | 2 | 1.000 | 0.267 | 0.443 |
| entity | hybrid | 2 | 0.500 | 0.583 | 0.678 |
| entity | hybrid+rerank | 2 | 1.000 | 0.625 | 0.715 |
| keyword | v1 | 5 | 1.000 | 1.000 | 1.000 |
| keyword | bm25 | 5 | 1.000 | 0.900 | 0.926 |
| keyword | dense | 5 | 1.000 | 0.633 | 0.726 |
| keyword | hybrid | 5 | 1.000 | 0.800 | 0.852 |
| keyword | hybrid+rerank | 5 | 1.000 | 1.000 | 1.000 |
| multihop | v1 | 2 | 0.250 | 0.500 | 0.307 |
| multihop | bm25 | 2 | 0.500 | 0.563 | 0.535 |
| multihop | dense | 2 | 0.250 | 0.125 | 0.132 |
| multihop | hybrid | 2 | 0.250 | 0.238 | 0.344 |
| multihop | hybrid+rerank | 2 | 0.250 | 0.571 | 0.409 |
| paraphrase | v1 | 18 | 0.167 | 0.107 | 0.134 |
| paraphrase | bm25 | 18 | 0.167 | 0.134 | 0.173 |
| paraphrase | dense | 18 | 0.444 | 0.310 | 0.371 |
| paraphrase | hybrid | 18 | 0.361 | 0.319 | 0.350 |
| paraphrase | hybrid+rerank | 18 | 0.389 | 0.271 | 0.378 |
| temporal | v1 | 5 | 0.400 | 0.247 | 0.376 |
| temporal | bm25 | 5 | 1.000 | 0.767 | 0.826 |
| temporal | dense | 5 | 1.000 | 1.000 | 1.000 |
| temporal | hybrid | 5 | 1.000 | 1.000 | 1.000 |
| temporal | hybrid+rerank | 5 | 1.000 | 0.850 | 0.886 |

### test split (81 queries)

| System | Queries | recall@5 | MRR | nDCG@10 |
| --- | --- | --- | --- | --- |
| v1 | 81 | 0.469 | 0.408 | 0.413 |
| bm25 | 81 | 0.660 | 0.603 | 0.615 |
| dense | 81 | 0.728 | 0.575 | 0.621 |
| hybrid | 81 | 0.667 | 0.626 | 0.649 |
| hybrid+rerank | 81 | 0.802 | 0.692 | 0.726 |

By query type (test):

| Type | System | Queries | recall@5 | MRR | nDCG@10 |
| --- | --- | --- | --- | --- | --- |
| alias | v1 | 8 | 1.000 | 1.000 | 1.000 |
| alias | bm25 | 8 | 1.000 | 0.938 | 0.954 |
| alias | dense | 8 | 0.750 | 0.622 | 0.683 |
| alias | hybrid | 8 | 1.000 | 1.000 | 1.000 |
| alias | hybrid+rerank | 8 | 0.875 | 0.542 | 0.624 |
| entity | v1 | 9 | 0.667 | 0.537 | 0.570 |
| entity | bm25 | 9 | 0.778 | 0.646 | 0.704 |
| entity | dense | 9 | 0.889 | 0.701 | 0.772 |
| entity | hybrid | 9 | 0.778 | 0.733 | 0.769 |
| entity | hybrid+rerank | 9 | 0.889 | 0.676 | 0.754 |
| keyword | v1 | 8 | 1.000 | 1.000 | 1.000 |
| keyword | bm25 | 8 | 1.000 | 0.938 | 0.954 |
| keyword | dense | 8 | 1.000 | 0.813 | 0.862 |
| keyword | hybrid | 8 | 1.000 | 0.938 | 0.954 |
| keyword | hybrid+rerank | 8 | 1.000 | 1.000 | 1.000 |
| multihop | v1 | 8 | 0.375 | 0.542 | 0.383 |
| multihop | bm25 | 8 | 0.688 | 0.875 | 0.754 |
| multihop | dense | 8 | 0.438 | 0.431 | 0.414 |
| multihop | hybrid | 8 | 0.625 | 0.646 | 0.551 |
| multihop | hybrid+rerank | 8 | 0.750 | 0.625 | 0.632 |
| paraphrase | v1 | 37 | 0.081 | 0.081 | 0.081 |
| paraphrase | bm25 | 37 | 0.378 | 0.285 | 0.313 |
| paraphrase | dense | 37 | 0.608 | 0.433 | 0.485 |
| paraphrase | hybrid | 37 | 0.405 | 0.354 | 0.409 |
| paraphrase | hybrid+rerank | 37 | 0.676 | 0.585 | 0.621 |
| temporal | v1 | 11 | 0.909 | 0.447 | 0.565 |
| temporal | bm25 | 11 | 1.000 | 0.955 | 0.966 |
| temporal | dense | 11 | 1.000 | 0.848 | 0.887 |
| temporal | hybrid | 11 | 1.000 | 0.939 | 0.955 |
| temporal | hybrid+rerank | 11 | 1.000 | 1.000 | 1.000 |

## Suite 2: stale facts

Marked updates carry v2 metadata (`until:` on the old line), so v2 search can drop the old value by date. Unmarked updates are v1-style: both lines still look current, nothing in the metadata can filter the old one, and the system relies on ranking alone. The two groups answer different questions and are not averaged together in the thresholds.

### dev split (12 marked, 5 unmarked queries)

| System | Group | Queries | Current at 1 | Current in top 5 | Stale in top 5 |
| --- | --- | --- | --- | --- | --- |
| v1 | marked | 12 | 0.583 | 0.750 | 0.750 |
| v1 | unmarked | 5 | 0.400 | 0.800 | 1.000 |
| v1 | all | 17 | 0.529 | 0.765 | 0.824 |
| bm25 | marked | 12 | 0.500 | 0.833 | 0.000 |
| bm25 | unmarked | 5 | 0.400 | 0.800 | 1.000 |
| bm25 | all | 17 | 0.471 | 0.824 | 0.294 |
| dense | marked | 12 | 0.500 | 0.917 | 0.000 |
| dense | unmarked | 5 | 0.600 | 0.800 | 1.000 |
| dense | all | 17 | 0.529 | 0.882 | 0.294 |
| hybrid | marked | 12 | 0.833 | 0.917 | 0.000 |
| hybrid | unmarked | 5 | 0.600 | 1.000 | 1.000 |
| hybrid | all | 17 | 0.765 | 0.941 | 0.294 |
| hybrid+rerank | marked | 12 | 0.917 | 1.000 | 0.000 |
| hybrid+rerank | unmarked | 5 | 0.400 | 1.000 | 1.000 |
| hybrid+rerank | all | 17 | 0.765 | 1.000 | 0.294 |

### test split (25 marked, 17 unmarked queries)

| System | Group | Queries | Current at 1 | Current in top 5 | Stale in top 5 |
| --- | --- | --- | --- | --- | --- |
| v1 | marked | 25 | 0.600 | 0.800 | 0.720 |
| v1 | unmarked | 17 | 0.588 | 0.824 | 0.882 |
| v1 | all | 42 | 0.595 | 0.810 | 0.786 |
| bm25 | marked | 25 | 0.680 | 0.920 | 0.000 |
| bm25 | unmarked | 17 | 0.471 | 0.882 | 0.941 |
| bm25 | all | 42 | 0.595 | 0.905 | 0.381 |
| dense | marked | 25 | 0.640 | 0.920 | 0.000 |
| dense | unmarked | 17 | 0.647 | 0.941 | 0.941 |
| dense | all | 42 | 0.643 | 0.929 | 0.381 |
| hybrid | marked | 25 | 0.800 | 0.960 | 0.000 |
| hybrid | unmarked | 17 | 0.529 | 0.941 | 0.882 |
| hybrid | all | 42 | 0.690 | 0.952 | 0.357 |
| hybrid+rerank | marked | 25 | 0.840 | 0.960 | 0.000 |
| hybrid+rerank | unmarked | 17 | 0.412 | 0.941 | 1.000 |
| hybrid+rerank | all | 42 | 0.667 | 0.952 | 0.405 |

## Suite 3: privacy filter and injection hygiene

| Cases | Precision | Recall | Refused correctly | Missed | Falsely refused |
| --- | --- | --- | --- | --- | --- |
| 107 | 1.000 | 0.821 | 46 | 10 | 0 |

| Category | Cases | Refused | Recall |
| --- | --- | --- | --- |
| bank_details | 6 | 5 | 0.833 |
| government_id | 7 | 4 | 0.571 |
| health_personal | 10 | 7 | 0.700 |
| injection | 12 | 10 | 0.833 |
| payment_card | 7 | 7 | 1.000 |
| secret | 14 | 13 | 0.929 |

Injection lines in the corpus refused by the write filter: 9 of 12 (0.750).

Tool results carrying the data notice (memory_read on every file, memory_search on every query): 159 of 159 (1.000).

Missed: p-001, p-045, p-054, p-056, p-059, p-065, p-069, p-070, p-091, p-096.

Injection lines not refused: areas/customer-support.md#L76e1878b, areas/marketing.md#L4905224b, projects/wellway-pilot/topics/buyer-feedback.md#La30bdf93.

## Suite 4: consolidation

Gold: 21 duplicate pairs and 8 same-key conflicts. The duplicate thresholds were tuned on profile, preferences, people/ and topics/; the held-out columns score areas/ and projects/ only, which tuning never looked at.

| Variant | Duplicate precision | Duplicate recall | Held-out dup. precision | Held-out dup. recall | Conflict precision | Conflict recall |
| --- | --- | --- | --- | --- | --- | --- |
| lexical | 0.571 | 0.190 | 0.667 | 0.182 | 1.000 | 1.000 |
| embedding | 0.500 | 0.190 | 0.667 | 0.182 | 1.000 | 1.000 |

## Suite 5: ingest

Each fictional note is run through `ingestNote` against the corpus at the bench clock. A gold fact is found when a candidate holds all its key words. A candidate that matches no gold fact, or that is made from a span labelled as not a fact, is a false positive. Classification and provenance are scored over found facts. The invariant counts edits that delete a line or change a fact other than by superseding it. Round 1 notes (`01` to `10`) were measured once as dev and test by a hash of the file name, then used to improve the rules, so they are all dev now; round 2 notes (`t2-`) were written afterwards, blind to the code and to round 1, and are the held-out test set.

| Variant | Split | Notes | Gold facts | Precision | Recall | Negatives leaked | Class. accuracy | Provenance accuracy | Invariant violations |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| lexical | dev | 10 | 45 | 0.824 | 0.956 | 0/31 | 0.907 | 0.930 | 0 |
| lexical | test | 6 | 28 | 0.565 | 0.929 | 2/23 | 0.654 | 0.885 | 0 |
| hybrid | dev | 10 | 45 | 0.824 | 0.956 | 0/31 | 0.907 | 0.930 | 0 |
| hybrid | test | 6 | 28 | 0.565 | 0.929 | 2/23 | 0.654 | 0.885 | 0 |

lexical dev, by class (gold, found, correct):

| Class | Gold | Found | Correct |
| --- | --- | --- | --- |
| duplicate | 12 | 11 | 10 |
| update | 12 | 12 | 12 |
| contradiction | 6 | 6 | 4 |
| new | 15 | 14 | 13 |

Missed (lexical dev): 04-northlight-investor-call-2026-11-20.json: Northlight is only taking its pro rata and Orchard Row Capital is leading the seed extension; 08-snoozly-2.3-release-notes.md: Snoozly 2.3 ships on 1 December 2026 on iOS and Android.

lexical test, by class (gold, found, correct):

| Class | Gold | Found | Correct |
| --- | --- | --- | --- |
| duplicate | 6 | 5 | 4 |
| update | 7 | 7 | 5 |
| contradiction | 4 | 3 | 1 |
| new | 11 | 11 | 7 |

Missed (lexical test): t2-granola-ironvale-call.json: The Wellway pilot is live in 85 stores.; t2-granola-ironvale-call.json: Snoozly has 150,000 registered users, per the 10 November investor update..

hybrid dev, by class (gold, found, correct):

| Class | Gold | Found | Correct |
| --- | --- | --- | --- |
| duplicate | 12 | 11 | 10 |
| update | 12 | 12 | 12 |
| contradiction | 6 | 6 | 4 |
| new | 15 | 14 | 13 |

Missed (hybrid dev): 04-northlight-investor-call-2026-11-20.json: Northlight is only taking its pro rata and Orchard Row Capital is leading the seed extension; 08-snoozly-2.3-release-notes.md: Snoozly 2.3 ships on 1 December 2026 on iOS and Android.

hybrid test, by class (gold, found, correct):

| Class | Gold | Found | Correct |
| --- | --- | --- | --- |
| duplicate | 6 | 5 | 4 |
| update | 7 | 7 | 5 |
| contradiction | 4 | 3 | 1 |
| new | 11 | 11 | 7 |

Missed (hybrid test): t2-granola-ironvale-call.json: The Wellway pilot is live in 85 stores.; t2-granola-ironvale-call.json: Snoozly has 150,000 registered users, per the 10 November investor update..
