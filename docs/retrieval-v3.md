# Retrieval v3: paraphrases and unmarked updates

The README admits two weak spots. Paraphrased questions: hybrid finds 0.405 of the answers in its top 5, dense alone 0.608, hybrid with rerank 0.676. Facts changed by writing a plain new line: the old value is still in the top 5 for 88% of queries (test split, 10 December 2026).

## What I expected, written before any code

Written after reading the retrieval code, the README and the **dev** queries with their labels, and before changing anything. Test queries were seen as text only, without their labels, to write the "also" phrasings.

Paraphrases:

1. **Score-aware fusion should help most.** RRF throws the scores away. A paraphrased question shares one topic word with many lines, so BM25 returns a full list of weak matches, and RRF at k = 60 gives a line ranked 15th in both lists (2/75 = 0.0267) more than a line dense ranks first and BM25 misses (1/61 = 0.0164). If BM25's score is divided by the best score the query could possibly get (every term matched, unknown words included), a weak list counts for little without any query classifier. Expected: paraphrase recall up to about dense's level, keyword and alias unchanged.
2. **"also" phrasings from the calling agent should help about as much as rerank**, at one embedding batch and no extra model. The agent is a language model and turns "nicked laptop" into "stolen device" for free.
3. **Rerank only when the channels disagree** should keep most of rerank's gain and avoid some of its harm on alias queries. Unsure: on dev, rerank hurt alias.
4. **Description in the embedded text**: small or negative. Every line of a file gets the same extra words, which pulls lines of one file together.

Unmarked updates:

5. **A deterministic same-subject check should catch most "same sentence, new number" updates** and miss reworded ones. Text overlap cannot tell "wholesale price is 4" from "retail price is 5" unless differing subject words veto the pair, so I expect to trade recall for few false alarms.
6. **Folding the older line under the newer one** should cut the stale rate roughly by the share of pairs caught. Marking alone would leave the measured rate where it is, although the reader is warned.

Rules: tune on dev only. With 36 dev queries one query is 0.028, so differences under two queries are noise. The test split was looked at in v2, so it is not held out.

## What changed

Search (`src/core/retrieval/*`):

- **Score fusion** replaces reciprocal rank fusion: `0.8 * cosine + 0.2 * (BM25 score / the best BM25 score this query could get)`. Words the memory does not hold count towards that best score, so a question in unusual words trusts BM25 less by itself. `fusion: "rrf"` still runs the old way.
- **The file's description is embedded with every line** and read by the reranker (`embeddingText`, `describedPassageText`), cut at 200 characters, left out when it is the "TODO" placeholder.
- **`also`** on `memory_search`: up to 4 other phrasings from the calling agent. All are embedded in one call, each costs one more vector query. The user's own words count 1, each phrasing 0.5.
- **Rerank blends** instead of replacing: half the reranker's score, half the fused score. Still opt-in.
- **Outdated lines are folded.** When two current lines give different values for the same fact, the newer takes the better place and the older is shown under it: `may be outdated, newer line: path:line | ...` in the text, `results[].outdated` in the data, with its id for `memory_supersede`. A folded line is not a result of its own, so `count` does not include it.

Writing (`memory_append`): the line is saved as before. `possible_updates` names each older line of that file it seems to replace, with the exact `memory_supersede` arguments in `supersede_with`. `memory_supersede` used to refuse a fact already in the file; it now reuses the plain line just saved and moves it into the chain, so closing the old line is one call and nothing is repeated. Only the same file is checked at write time. Search checks across files.

**After deploying**, every line's embedded text has changed, so the whole memory is embedded again. The Worker's reconcile pass does this by itself, a bounded number of lines at a time, or `npm run reindex` does it at once. Old vectors answer until their file is done. Changing a file's description now re-embeds that file.

## The outdated check

`looksLikeUpdate` and `findOutdated` in `src/core/retrieval/updates.ts`. No model. It splits a line into subject words and values (money, percentages, dates, times, durations, counts, names, statuses, yes or no) and pairs two lines only when:

- exactly one kind of value differs ("September churn 4 percent" and "October churn 5 percent" differ in two);
- neither has subject words the other lacks, unless the newer line tells the change itself ("raised from 60 to 120");
- they are filed where they can be about one thing: not two people, not two projects, not short lines under two headings;
- one is clearly newer. Same-day lines are left alone, and an `[inferred]` line never casts doubt on a `[stated]` one.

Two current lines with the same `key:` always pair; two different keys never do.

It misses rewording on purpose. "Farid likes news by phone" and "Farid asked for everything in writing" need a reader who understands them, which is the calling agent.

## Experiments (dev split, 36 queries, one query is 0.028)

| What | recall@5 | MRR | nDCG@10 | Paraphrase recall@5 | Kept |
|---|---|---|---|---|---|
| v2 hybrid: RRF, k 60 | 0.583 | 0.538 | 0.570 | 0.361 | baseline |
| RRF k 10, dense weighted 1 to 3 | 0.597 to 0.653 | 0.503 to 0.543 | 0.554 to 0.580 | 0.306 to 0.500 | no |
| Score fusion, dense share 0.8 | 0.653 | 0.512 | 0.567 | 0.444 | yes |
| Same, BM25 divided by the top match's score | 0.597 | 0.504 | 0.545 | 0.306 | no: a weak list looks strong |
| Same, cosine rescaled from 0.5 | 0.681 | 0.510 | 0.559 | 0.500 | no: one query, one more constant |
| Embedding the text alone, no file name | 0.597 | 0.478 | 0.522 | 0.361 | no |
| Text first, context last | 0.611 | 0.479 | 0.534 | 0.444 | no |
| File path instead of name | 0.639 | 0.494 | 0.553 | 0.389 | no |
| Adding aliases to every line | 0.694 | 0.560 | 0.634 | 0.500 | no: description did more |
| **Adding the description, RRF** | 0.667 | 0.510 | 0.578 | 0.417 | |
| **Adding the description, score fusion** | 0.764 | 0.575 | 0.652 | 0.611 | yes |
| Description and aliases, score fusion | 0.694 | 0.598 | 0.659 | 0.472 | no |
| No query instruction | 0.653 | 0.516 | 0.567 | 0.444 | no |
| Rerank order alone, top 20, with description | 0.694 | 0.606 | 0.667 | 0.583 | no |
| Rerank blended, share 0.4 to 0.8 | 0.778 to 0.806 | 0.601 to 0.639 | 0.667 to 0.707 | 0.639 to 0.722 | yes, at 0.5 |
| Rerank only when the channels disagree | 0.708 to 0.722 | 0.619 to 0.637 | 0.685 to 0.697 | 0.583 | no: blending did better |
| Stronger recency bonus (up to 8 times) | 0.708 to 0.764 | 0.558 to 0.595 | 0.634 to 0.665 | 0.500 to 0.611 | no: no clear gain |

The aliases, text and path rows and the two rescaling rows use score fusion with cosine rescaled from 0.5 or as named; the last six rows use the described text. The final code also stops doubling the description on file-level entries, which is why the shipped dev row is higher (0.792).

Against what I expected: (1) was half right, score fusion alone gave two or three queries. (4) was wrong, and was the most useful experiment: the description was the largest single gain. "The CTO" and "the pharmacy chain" are in descriptions, not in lines. (3) was wrong: blending beat gating. (2) held, with the limits below. (5) and (6) held.

`also`, on dev, was combined three ways: best of the phrasings, plain mean, and a mean in which the user's words count double. The last was best or level (recall@5 0.903, MRR 0.801). **I had seen the dev gold labels before writing the dev phrasings, so dev only chose the formula and says nothing about the gain.**

## Results (test split, 81 queries, 26 December 2026)

From `bench/results/latest.md`. The v2 rows are unchanged to the last digit.

| System | recall@5 | MRR | nDCG@10 | Paraphrase recall@5 (37) |
|---|---|---|---|---|
| v2 hybrid | 0.667 | 0.626 | 0.649 | 0.405 |
| v2 hybrid + rerank | 0.802 | 0.692 | 0.726 | 0.676 |
| v3 lexical (no model) | 0.660 | 0.606 | 0.623 | 0.378 |
| v3 lexical + also | 0.846 | 0.761 | 0.796 | 0.784 |
| **v3 hybrid (default)** | **0.858** | **0.760** | **0.794** | **0.851** |
| v3 hybrid + also | 0.932 | 0.862 | 0.885 | 0.986 |
| v3 hybrid + rerank | 0.883 | 0.812 | 0.834 | 0.892 |

Unmarked updates, 17 test queries:

| System | Current at 1 | Current in top 5 | Stale in top 5 as its own result | Stale shown under the newer line |
|---|---|---|---|---|
| v2 hybrid | 0.529 | 0.941 | 0.882 | none |
| v3 lexical | 0.706 | 0.882 | 0.471 | 0.471 |
| v3 hybrid | 0.647 | 0.941 | 0.412 | 0.471 |

Where v3 hybrid is worse than v2 hybrid on test: alias queries (recall@5 0.875 against 1.000, MRR 0.896 against 1.000) and MRR on entity queries (0.620 against 0.733) and multi-hop queries (0.622 against 0.646). These groups have 8 or 9 queries each.

## False alarms

| Where | Result |
|---|---|
| Labelled lookalike pairs, dev | 0 of 31 wrongly flagged, 24 of 25 updates caught |
| Labelled lookalike pairs, test | 1 of 59 wrongly flagged, 36 of 43 updates caught |
| All 430 current lines of the corpus | 21 flagged. 19 are in the gold labels. The other 2 are real contradictions (two files give different joining dates for one person), though neither is a later update |
| Marked updates with their metadata ignored | 44 of 44 pairs recognised |
| Unmarked update pairs in the corpus | dev 3 of 6, test 8 of 17 |
| Gold line of a retrieval query folded away | 0 of 117 queries, every v3 system |
| Current line of a stale query folded away | 0 of 59 queries |

## Read these numbers with care

- The test split was looked at in v2, and the README quoted its weak spots, which chose this work. It is not held out.
- I wrote the labelled pairs and the check. The first 130 pairs came before the code, but I had already thought about the design, so the pair scores flatter it.
- The corpus run of the check showed me one false alarm ("no more than two people from one team may be away" against "the team is 18 people") in a file outside the tuning slice. I fixed its causes in general terms (a limit against a size, "from" without "to") and measured again, so the corpus counts are not held out either. Before that fix: 22 flagged, 1 unrelated.
- A unit test then found that "the pillow now costs 35 pounds" outdated "the pillow case costs 9 pounds". No lookalike pair had a word like "now" in it, so I fixed the rule and added 28 pairs that do.
- The test phrasings for `also` were written from the query text alone, before any corpus file or test label was read. But I knew the file names, what the queries said together and the dev labels, as an agent that had called `memory_list` partly would. Treat the "+also" rows as what a well-informed agent gets.
- The description gain needs descriptions that say what a file is about. Files with the "TODO" placeholder get none of it.
- The reranked rows use the local int8 copy of the model. None of the v3 rows has been run on Cloudflare.

## CPU

`node scripts/cpu-search.ts 60`, Node 22 on a shared, busy 4-core machine, two runs each, medians in ms of CPU time. "Before" is commit 4155ed9 with the same script. The hybrid rows stub the models and the vector index, which run outside the Worker.

| Call | Before | After |
|---|---|---|
| Search, first after a write | 46.6, 47.8 | 47.5, 49.3 |
| Search, cached | 0.5, 0.7 | 0.7, 0.9 |
| Search, cached, 3 phrasings | not available | 1.2, 1.4 |
| Hybrid search, cached | 0.6, 0.7 | 1.1, 1.4 |
| Hybrid search, cached, 3 phrasings | not available | 1.4, 1.6 |
| `memory_append` of one line | 1.3, 1.4 | 2.1, 2.3 |

So the new work costs under 1 ms a call here. On Workers the v2 figures were several times higher than on Node for cached searches (4.1 ms lexical, 5.2 ms hybrid), so expect more there; it has not been measured. The first search after a write was over the free plan's 10 ms before and still is. The outdated check looks at the first 60 results only, and reads each line once per snapshot.
