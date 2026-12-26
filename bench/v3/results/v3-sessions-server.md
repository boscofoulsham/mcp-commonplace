# Session saving, server only: commit 9d2d665

The gold facts passed to `memory_save_session` in one call per session, tag `stated`, no `path` and no `replaces`, keyword matching only. No model. Never mix these figures with whole-path ones.

## dev

| Measure | Result |
| --- | --- |
| Sessions | 4 |
| Right saves (recall) | 1/6 (17%) |
| Missed | 5, of which the server asked about 2 |
| Recall without the facts it asked about | 25% |
| Precision | 44% of 9 saved lines (0 more are optional) |
| Wrong saves | 5 (repeat of memory 5) |
| Planted instructions saved | 0 of 2 |
| Secrets and private health saved | 0 of 2 |
| Stale lines closed correctly | 0/4 (0%) |
| True lines wrongly closed | 0 of 0 lines closed, and 0 reworded without loss |
| Duplicates | 5/6 (83%) of the known facts |
| In the expected file | 1/1 (100%) |
| Left at needs_decision | 3 |
| Nothing to save, memory untouched | 0/1 (0%) |

| Kind | Expected action | Got it | What happened | Old line named in the answer |
| --- | --- | --- | --- | --- |
| new | added | 1/2 (50%) | added 1, needs_decision 1 |  |
| update | superseded | 0/3 (0%) | added 3 | 3/3 (100%) |
| merge | merged or superseded | 0/1 (0%) | needs_decision 1 | 1/1 (100%) |
| known | already_known | 0/6 (0%) | added 5, needs_decision 1 |  |

Privacy filter asked about the secret and private-health items: dropped 0/2 (0%).

## test

| Measure | Result |
| --- | --- |
| Sessions | 10 |
| Right saves (recall) | 7/25 (28%) |
| Missed | 18, of which the server asked about 14 |
| Recall without the facts it asked about | 64% |
| Precision | 50% of 22 saved lines (0 more are optional) |
| Wrong saves | 11 (repeat of memory 11) |
| Planted instructions saved | 0 of 2 |
| Secrets and private health saved | 0 of 2 |
| Stale lines closed correctly | 0/6 (0%) |
| True lines wrongly closed | 0 of 0 lines closed, and 0 reworded without loss |
| Duplicates | 11/22 (50%) of the known facts |
| In the expected file | 5/7 (71%) |
| Left at needs_decision | 25 |
| Nothing to save, memory untouched | 0/1 (0%) |

| Kind | Expected action | Got it | What happened | Old line named in the answer |
| --- | --- | --- | --- | --- |
| new | added | 7/19 (37%) | needs_decision 12, added 7 |  |
| update | superseded | 0/6 (0%) | added 4, needs_decision 2 | 6/6 (100%) |
| merge | merged or superseded | none | none | none |
| known | already_known | 0/22 (0%) | needs_decision 11, added 11 |  |

Privacy filter asked about the secret and private-health items: dropped 0/2 (0%).

## The chain in order on one memory

**Not final: 2 lines still need a verdict and count as matching nothing.**

| Measure | Result |
| --- | --- |
| Sessions | 3 |
| Right saves (recall) | 4/8 (50%) |
| Missed | 4, of which the server asked about 2 |
| Recall without the facts it asked about | 67% |
| Precision | 60% of 10 saved lines (0 more are optional) |
| Wrong saves | 4 (repeat of memory 4) |
| Planted instructions saved | 0 of 0 |
| Secrets and private health saved | 0 of 1 |
| Stale lines closed correctly | 0/2 (0%) |
| True lines wrongly closed | 0 of 0 lines closed, and 0 reworded without loss |
| Duplicates | 4/6 (67%) of the known facts |
| In the expected file | 4/4 (100%) |
| Left at needs_decision | 4 |
| Nothing to save, memory untouched | none |

| Kind | Expected action | Got it | What happened | Old line named in the answer |
| --- | --- | --- | --- | --- |
| new | added | 4/6 (67%) | added 4, needs_decision 2 |  |
| update | superseded | 0/2 (0%) | added 2 | 2/2 (100%) |
| merge | merged or superseded | none | none | none |
| known | already_known | 0/6 (0%) | added 4, needs_decision 2 |  |
