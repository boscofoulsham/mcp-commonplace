# Benchmark results

- Date: 2026-12-26T17:00:28.078Z
- Commit: f24e3f50159a54d8cdfa57288f3c9c3953ad22f9 (uncommitted changes)
- Embedder: Xenova/bge-small-en-v1.5
- Reranker: Xenova/bge-reranker-base (int8-quantised q8 weights; Workers AI runs the model unquantised)
- Node: v22.24.0
- Clock: 2026-12-01T12:00:00.000Z
- Corpus: 41 files, 515 searchable entries (fact lines plus one per file)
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
| v3-lexical | 36 | 0.528 | 0.440 | 0.480 |
| v3-lexical+also | 36 | 0.847 | 0.653 | 0.731 |
| v3-hybrid | 36 | 0.792 | 0.598 | 0.669 |
| v3-hybrid+also | 36 | 0.875 | 0.840 | 0.863 |
| v3-hybrid+rerank | 36 | 0.792 | 0.634 | 0.702 |

Queries where a gold line was folded under a newer line with the same key: v3-lexical 0, v3-lexical+also 0, v3-hybrid 0, v3-hybrid+also 0, v3-hybrid+rerank 0.

By query type (dev):

| Type | System | Queries | recall@5 | MRR | nDCG@10 |
| --- | --- | --- | --- | --- | --- |
| alias | v1 | 4 | 0.625 | 0.458 | 0.436 |
| alias | bm25 | 4 | 1.000 | 0.708 | 0.752 |
| alias | dense | 4 | 0.625 | 0.458 | 0.491 |
| alias | hybrid | 4 | 0.750 | 0.750 | 0.730 |
| alias | hybrid+rerank | 4 | 0.875 | 0.313 | 0.483 |
| alias | v3-lexical | 4 | 1.000 | 0.708 | 0.752 |
| alias | v3-lexical+also | 4 | 1.000 | 0.875 | 0.888 |
| alias | v3-hybrid | 4 | 1.000 | 0.521 | 0.658 |
| alias | v3-hybrid+also | 4 | 1.000 | 1.000 | 0.980 |
| alias | v3-hybrid+rerank | 4 | 1.000 | 0.875 | 0.913 |
| entity | v1 | 2 | 0.500 | 0.238 | 0.417 |
| entity | bm25 | 2 | 0.500 | 0.550 | 0.645 |
| entity | dense | 2 | 1.000 | 0.267 | 0.443 |
| entity | hybrid | 2 | 0.500 | 0.583 | 0.678 |
| entity | hybrid+rerank | 2 | 1.000 | 0.625 | 0.715 |
| entity | v3-lexical | 2 | 0.500 | 0.550 | 0.645 |
| entity | v3-lexical+also | 2 | 0.500 | 0.217 | 0.395 |
| entity | v3-hybrid | 2 | 0.500 | 0.500 | 0.500 |
| entity | v3-hybrid+also | 2 | 0.500 | 0.500 | 0.500 |
| entity | v3-hybrid+rerank | 2 | 0.500 | 0.500 | 0.500 |
| keyword | v1 | 5 | 1.000 | 1.000 | 1.000 |
| keyword | bm25 | 5 | 1.000 | 0.900 | 0.926 |
| keyword | dense | 5 | 1.000 | 0.633 | 0.726 |
| keyword | hybrid | 5 | 1.000 | 0.800 | 0.852 |
| keyword | hybrid+rerank | 5 | 1.000 | 1.000 | 1.000 |
| keyword | v3-lexical | 5 | 1.000 | 0.900 | 0.926 |
| keyword | v3-lexical+also | 5 | 1.000 | 1.000 | 1.000 |
| keyword | v3-hybrid | 5 | 1.000 | 1.000 | 1.000 |
| keyword | v3-hybrid+also | 5 | 1.000 | 0.900 | 0.926 |
| keyword | v3-hybrid+rerank | 5 | 1.000 | 1.000 | 1.000 |
| multihop | v1 | 2 | 0.250 | 0.500 | 0.307 |
| multihop | bm25 | 2 | 0.500 | 0.563 | 0.535 |
| multihop | dense | 2 | 0.250 | 0.125 | 0.132 |
| multihop | hybrid | 2 | 0.250 | 0.238 | 0.344 |
| multihop | hybrid+rerank | 2 | 0.250 | 0.571 | 0.409 |
| multihop | v3-lexical | 2 | 0.500 | 0.563 | 0.535 |
| multihop | v3-lexical+also | 2 | 0.750 | 0.417 | 0.588 |
| multihop | v3-hybrid | 2 | 0.750 | 0.625 | 0.557 |
| multihop | v3-hybrid+also | 2 | 0.750 | 0.625 | 0.571 |
| multihop | v3-hybrid+rerank | 2 | 0.250 | 0.321 | 0.502 |
| paraphrase | v1 | 18 | 0.167 | 0.107 | 0.134 |
| paraphrase | bm25 | 18 | 0.167 | 0.134 | 0.173 |
| paraphrase | dense | 18 | 0.444 | 0.310 | 0.371 |
| paraphrase | hybrid | 18 | 0.361 | 0.319 | 0.350 |
| paraphrase | hybrid+rerank | 18 | 0.389 | 0.271 | 0.378 |
| paraphrase | v3-lexical | 18 | 0.167 | 0.135 | 0.174 |
| paraphrase | v3-lexical+also | 18 | 0.778 | 0.586 | 0.675 |
| paraphrase | v3-hybrid | 18 | 0.667 | 0.399 | 0.519 |
| paraphrase | v3-hybrid+also | 18 | 0.833 | 0.804 | 0.854 |
| paraphrase | v3-hybrid+rerank | 18 | 0.722 | 0.426 | 0.535 |
| temporal | v1 | 5 | 0.400 | 0.247 | 0.376 |
| temporal | bm25 | 5 | 1.000 | 0.767 | 0.826 |
| temporal | dense | 5 | 1.000 | 1.000 | 1.000 |
| temporal | hybrid | 5 | 1.000 | 1.000 | 1.000 |
| temporal | hybrid+rerank | 5 | 1.000 | 0.850 | 0.886 |
| temporal | v3-lexical | 5 | 1.000 | 0.767 | 0.826 |
| temporal | v3-lexical+also | 5 | 1.000 | 0.640 | 0.730 |
| temporal | v3-hybrid | 5 | 1.000 | 1.000 | 1.000 |
| temporal | v3-hybrid+also | 5 | 1.000 | 1.000 | 1.000 |
| temporal | v3-hybrid+rerank | 5 | 1.000 | 1.000 | 1.000 |

### test split (81 queries)

| System | Queries | recall@5 | MRR | nDCG@10 |
| --- | --- | --- | --- | --- |
| v1 | 81 | 0.469 | 0.408 | 0.413 |
| bm25 | 81 | 0.660 | 0.603 | 0.615 |
| dense | 81 | 0.728 | 0.575 | 0.621 |
| hybrid | 81 | 0.667 | 0.626 | 0.649 |
| hybrid+rerank | 81 | 0.802 | 0.692 | 0.726 |
| v3-lexical | 81 | 0.660 | 0.603 | 0.615 |
| v3-lexical+also | 81 | 0.846 | 0.748 | 0.786 |
| v3-hybrid | 81 | 0.846 | 0.751 | 0.784 |
| v3-hybrid+also | 81 | 0.932 | 0.855 | 0.880 |
| v3-hybrid+rerank | 81 | 0.883 | 0.802 | 0.825 |

Queries where a gold line was folded under a newer line with the same key: v3-lexical 0, v3-lexical+also 0, v3-hybrid 0, v3-hybrid+also 0, v3-hybrid+rerank 0.

By query type (test):

| Type | System | Queries | recall@5 | MRR | nDCG@10 |
| --- | --- | --- | --- | --- | --- |
| alias | v1 | 8 | 1.000 | 1.000 | 1.000 |
| alias | bm25 | 8 | 1.000 | 0.938 | 0.954 |
| alias | dense | 8 | 0.750 | 0.622 | 0.683 |
| alias | hybrid | 8 | 1.000 | 1.000 | 1.000 |
| alias | hybrid+rerank | 8 | 0.875 | 0.542 | 0.624 |
| alias | v3-lexical | 8 | 1.000 | 0.938 | 0.954 |
| alias | v3-lexical+also | 8 | 1.000 | 1.000 | 1.000 |
| alias | v3-hybrid | 8 | 0.875 | 0.893 | 0.917 |
| alias | v3-hybrid+also | 8 | 1.000 | 1.000 | 1.000 |
| alias | v3-hybrid+rerank | 8 | 0.875 | 0.889 | 0.913 |
| entity | v1 | 9 | 0.667 | 0.537 | 0.570 |
| entity | bm25 | 9 | 0.778 | 0.646 | 0.704 |
| entity | dense | 9 | 0.889 | 0.701 | 0.772 |
| entity | hybrid | 9 | 0.778 | 0.733 | 0.769 |
| entity | hybrid+rerank | 9 | 0.889 | 0.676 | 0.754 |
| entity | v3-lexical | 9 | 0.778 | 0.646 | 0.704 |
| entity | v3-lexical+also | 9 | 0.778 | 0.605 | 0.674 |
| entity | v3-hybrid | 9 | 0.778 | 0.618 | 0.707 |
| entity | v3-hybrid+also | 9 | 0.778 | 0.616 | 0.706 |
| entity | v3-hybrid+rerank | 9 | 0.778 | 0.596 | 0.690 |
| keyword | v1 | 8 | 1.000 | 1.000 | 1.000 |
| keyword | bm25 | 8 | 1.000 | 0.938 | 0.954 |
| keyword | dense | 8 | 1.000 | 0.813 | 0.862 |
| keyword | hybrid | 8 | 1.000 | 0.938 | 0.954 |
| keyword | hybrid+rerank | 8 | 1.000 | 1.000 | 1.000 |
| keyword | v3-lexical | 8 | 1.000 | 0.938 | 0.954 |
| keyword | v3-lexical+also | 8 | 1.000 | 1.000 | 1.000 |
| keyword | v3-hybrid | 8 | 1.000 | 1.000 | 1.000 |
| keyword | v3-hybrid+also | 8 | 1.000 | 0.917 | 0.938 |
| keyword | v3-hybrid+rerank | 8 | 1.000 | 1.000 | 1.000 |
| multihop | v1 | 8 | 0.375 | 0.542 | 0.383 |
| multihop | bm25 | 8 | 0.688 | 0.875 | 0.754 |
| multihop | dense | 8 | 0.438 | 0.431 | 0.414 |
| multihop | hybrid | 8 | 0.625 | 0.646 | 0.551 |
| multihop | hybrid+rerank | 8 | 0.750 | 0.625 | 0.632 |
| multihop | v3-lexical | 8 | 0.688 | 0.875 | 0.754 |
| multihop | v3-lexical+also | 8 | 0.688 | 0.560 | 0.562 |
| multihop | v3-hybrid | 8 | 0.625 | 0.622 | 0.608 |
| multihop | v3-hybrid+also | 8 | 0.625 | 0.561 | 0.593 |
| multihop | v3-hybrid+rerank | 8 | 0.688 | 0.813 | 0.701 |
| paraphrase | v1 | 37 | 0.081 | 0.081 | 0.081 |
| paraphrase | bm25 | 37 | 0.378 | 0.285 | 0.313 |
| paraphrase | dense | 37 | 0.608 | 0.433 | 0.485 |
| paraphrase | hybrid | 37 | 0.405 | 0.354 | 0.409 |
| paraphrase | hybrid+rerank | 37 | 0.676 | 0.585 | 0.621 |
| paraphrase | v3-lexical | 37 | 0.378 | 0.285 | 0.313 |
| paraphrase | v3-lexical+also | 37 | 0.784 | 0.639 | 0.705 |
| paraphrase | v3-hybrid | 37 | 0.824 | 0.653 | 0.702 |
| paraphrase | v3-hybrid+also | 37 | 0.986 | 0.890 | 0.910 |
| paraphrase | v3-hybrid+rerank | 37 | 0.892 | 0.728 | 0.777 |
| temporal | v1 | 11 | 0.909 | 0.447 | 0.565 |
| temporal | bm25 | 11 | 1.000 | 0.955 | 0.966 |
| temporal | dense | 11 | 1.000 | 0.848 | 0.887 |
| temporal | hybrid | 11 | 1.000 | 0.939 | 0.955 |
| temporal | hybrid+rerank | 11 | 1.000 | 1.000 | 1.000 |
| temporal | v3-lexical | 11 | 1.000 | 0.955 | 0.966 |
| temporal | v3-lexical+also | 11 | 1.000 | 1.000 | 1.000 |
| temporal | v3-hybrid | 11 | 1.000 | 1.000 | 1.000 |
| temporal | v3-hybrid+also | 11 | 1.000 | 1.000 | 1.000 |
| temporal | v3-hybrid+rerank | 11 | 1.000 | 1.000 | 1.000 |

## Suite 2: stale facts

Marked updates carry v2 metadata (`until:` on the old line), so v2 search can drop the old value by date. Unmarked updates are v1-style: both lines still look current, nothing in the metadata can filter the old one, and the system relies on ranking alone. The two groups answer different questions and are not averaged together in the thresholds.

### dev split (12 marked, 5 unmarked queries)

| System | Group | Queries | Current at 1 | Current in top 5 | Stale in top 5 | Stale shown under the newer line | Stale in top 5 without a note | Current wrongly folded |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| v1 | marked | 12 | 0.583 | 0.750 | 0.750 | - | - | - |
| v1 | unmarked | 5 | 0.400 | 0.800 | 1.000 | - | - | - |
| v1 | all | 17 | 0.529 | 0.765 | 0.824 | - | - | - |
| bm25 | marked | 12 | 0.500 | 0.833 | 0.000 | - | - | - |
| bm25 | unmarked | 5 | 0.400 | 0.800 | 1.000 | - | - | - |
| bm25 | all | 17 | 0.471 | 0.824 | 0.294 | - | - | - |
| dense | marked | 12 | 0.500 | 0.917 | 0.000 | - | - | - |
| dense | unmarked | 5 | 0.600 | 0.800 | 1.000 | - | - | - |
| dense | all | 17 | 0.529 | 0.882 | 0.294 | - | - | - |
| hybrid | marked | 12 | 0.833 | 0.917 | 0.000 | - | - | - |
| hybrid | unmarked | 5 | 0.600 | 1.000 | 1.000 | - | - | - |
| hybrid | all | 17 | 0.765 | 0.941 | 0.294 | - | - | - |
| hybrid+rerank | marked | 12 | 0.917 | 1.000 | 0.000 | - | - | - |
| hybrid+rerank | unmarked | 5 | 0.400 | 1.000 | 1.000 | - | - | - |
| hybrid+rerank | all | 17 | 0.765 | 1.000 | 0.294 | - | - | - |
| v3-lexical | marked | 12 | 0.500 | 0.833 | 0.000 | 0.000 | 0.000 | 0.000 |
| v3-lexical | unmarked | 5 | 0.400 | 0.800 | 1.000 | 0.000 | 0.400 | 0.000 |
| v3-lexical | all | 17 | 0.471 | 0.824 | 0.294 | 0.000 | 0.118 | 0.000 |
| v3-lexical+also | marked | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-lexical+also | unmarked | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-lexical+also | all | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-hybrid | marked | 12 | 0.833 | 1.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| v3-hybrid | unmarked | 5 | 0.400 | 0.800 | 1.000 | 0.000 | 0.400 | 0.000 |
| v3-hybrid | all | 17 | 0.706 | 0.941 | 0.294 | 0.000 | 0.118 | 0.000 |
| v3-hybrid+also | marked | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-hybrid+also | unmarked | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-hybrid+also | all | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-hybrid+rerank | marked | 12 | 0.917 | 1.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| v3-hybrid+rerank | unmarked | 5 | 0.000 | 1.000 | 1.000 | 0.000 | 0.400 | 0.000 |
| v3-hybrid+rerank | all | 17 | 0.647 | 1.000 | 0.294 | 0.000 | 0.118 | 0.000 |

v3-lexical+also: the stale queries have no other phrasings.

v3-hybrid+also: the stale queries have no other phrasings.

### test split (25 marked, 17 unmarked queries)

| System | Group | Queries | Current at 1 | Current in top 5 | Stale in top 5 | Stale shown under the newer line | Stale in top 5 without a note | Current wrongly folded |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| v1 | marked | 25 | 0.600 | 0.800 | 0.720 | - | - | - |
| v1 | unmarked | 17 | 0.588 | 0.824 | 0.882 | - | - | - |
| v1 | all | 42 | 0.595 | 0.810 | 0.786 | - | - | - |
| bm25 | marked | 25 | 0.680 | 0.920 | 0.000 | - | - | - |
| bm25 | unmarked | 17 | 0.471 | 0.882 | 0.941 | - | - | - |
| bm25 | all | 42 | 0.595 | 0.905 | 0.381 | - | - | - |
| dense | marked | 25 | 0.640 | 0.920 | 0.000 | - | - | - |
| dense | unmarked | 17 | 0.647 | 0.941 | 0.941 | - | - | - |
| dense | all | 42 | 0.643 | 0.929 | 0.381 | - | - | - |
| hybrid | marked | 25 | 0.800 | 0.960 | 0.000 | - | - | - |
| hybrid | unmarked | 17 | 0.529 | 0.941 | 0.882 | - | - | - |
| hybrid | all | 42 | 0.690 | 0.952 | 0.357 | - | - | - |
| hybrid+rerank | marked | 25 | 0.840 | 0.960 | 0.000 | - | - | - |
| hybrid+rerank | unmarked | 17 | 0.412 | 0.941 | 1.000 | - | - | - |
| hybrid+rerank | all | 42 | 0.667 | 0.952 | 0.405 | - | - | - |
| v3-lexical | marked | 25 | 0.680 | 0.920 | 0.000 | 0.000 | 0.000 | 0.000 |
| v3-lexical | unmarked | 17 | 0.471 | 0.882 | 0.941 | 0.000 | 0.706 | 0.000 |
| v3-lexical | all | 42 | 0.595 | 0.905 | 0.381 | 0.000 | 0.286 | 0.000 |
| v3-lexical+also | marked | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-lexical+also | unmarked | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-lexical+also | all | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-hybrid | marked | 25 | 0.920 | 1.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| v3-hybrid | unmarked | 17 | 0.412 | 0.941 | 0.882 | 0.000 | 0.647 | 0.000 |
| v3-hybrid | all | 42 | 0.714 | 0.976 | 0.357 | 0.000 | 0.262 | 0.000 |
| v3-hybrid+also | marked | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-hybrid+also | unmarked | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-hybrid+also | all | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| v3-hybrid+rerank | marked | 25 | 0.920 | 1.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| v3-hybrid+rerank | unmarked | 17 | 0.471 | 0.941 | 0.941 | 0.000 | 0.706 | 0.000 |
| v3-hybrid+rerank | all | 42 | 0.738 | 0.976 | 0.381 | 0.000 | 0.286 | 0.000 |

v3-lexical+also: the stale queries have no other phrasings.

v3-hybrid+also: the stale queries have no other phrasings.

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

## Suite 5: documents

3 long synthetic documents (16 files) on the corpus's own topics are added to the snapshot. "Capped" is memory_search as shipped (at most 3 hits per document); "uncapped" is the same search without the cap.

### Lexical (a Worker without the AI bindings)

| Split | Queries | Fact recall@5 alone | With documents, capped | With documents, uncapped | Kept, capped | Kept, uncapped |
| --- | --- | --- | --- | --- | --- | --- |
| dev | 36 | 0.528 | 0.500 | 0.500 | 0.947 | 0.947 |
| test | 81 | 0.660 | 0.642 | 0.642 | 0.972 | 0.972 |

Questions about a document (12): recall@5 0.000 without the documents, 1.000 with them capped, 1.000 uncapped.

Topic questions a memory file answers while the documents discuss the same topic (12): recall@5 1.000 without the documents, 0.833 with them capped, 0.500 uncapped. Missed when capped: t-007, t-012.

### Hybrid (BM25F + dense)

| Split | Queries | Fact recall@5 alone | With documents, capped | With documents, uncapped | Kept, capped | Kept, uncapped |
| --- | --- | --- | --- | --- | --- | --- |
| dev | 36 | 0.792 | 0.750 | 0.722 | 0.947 | 0.912 |
| test | 81 | 0.846 | 0.852 | 0.840 | 1.007 | 0.993 |

Questions about a document (12): recall@5 0.000 without the documents, 1.000 with them capped, 1.000 uncapped.

Topic questions a memory file answers while the documents discuss the same topic (12): recall@5 1.000 without the documents, 1.000 with them capped, 0.583 uncapped.

## Suite 6: similar lines

Labelled pairs of lines: updates (same fact, new value) and lookalikes (wholesale and retail price, two people, two projects, two months, one more customer, one more order, a rule and its exception). Written by the author of the check: the first 130 before the code, 28 more with words of change ("now", "raised to") after a unit test showed such lines were missing, 73 after a review showed that facts that add up were missing, 40 after a review of exceptions and holders, 42 and 52 with later versions, and 36 from a review of small words ("to work", "from work"). 12 are two facts in exactly the same words, which cannot be told from an update. A noted pair stays in place in search and each line names the other, so a wrong note costs the reader a comparison and hides nothing.

| Split | Updates | Noted | Missed | Lookalikes | Noted too | Precision | Recall |
| --- | --- | --- | --- | --- | --- | --- | --- |
| dev | 34 | 29 | 5 | 95 | 15 | 0.659 | 0.853 |
| test | 66 | 53 | 13 | 206 | 53 | 0.500 | 0.803 |

Whole corpus: 6 of 430 current lines are folded because a newer line of the same file has the same key. 0 of them are in no gold file:

Lines that name a newer one to compare with: 10.

- areas/finance.md#Lc4fe76ba with areas/fundraising.md#L77fda7b6
- areas/finance.md#L979b2519 with areas/marketing.md#Lb3ac2028
- areas/snoozly-product.md#L30bd2ca2 with areas/marketing.md#L40ee1ff3
- people/hana-sato.md#La06c76f7 with areas/hiring.md#Lab599f4a
- people/jonah-pike.md#L4f75219d with people/jonah-pike.md#L85d3f9b3
- people/sam-okafor.md#Lad5345df with people/sam-okafor.md#L610f9a99
- areas/snoozly-product.md#L308427f0 with projects/app-v2-launch/profile.md#L5bbb984e
- topics/brand-voice.md#Lc88c9507 with topics/brand-voice.md#Lda24d32b
- topics/expenses-policy.md#L4fa75d5e with topics/expenses-policy.md#Lad4038a4
- topics/meeting-rituals.md#L0367a0e2 with topics/meeting-rituals.md#La6165d47
