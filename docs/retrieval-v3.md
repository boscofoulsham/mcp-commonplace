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
- **Outdated lines are folded, but only when the words prove it.** When two current lines are the same text, word for word, with one value changed, the newer takes the better place and the older is shown under it: `may be outdated, newer line: path:line | ...` in the text, `results[].outdated` in the data, with its id for `memory_supersede`. A folded line is not a result of its own, so `count` does not include it.
- **Lines that may be outdated stay where they are** and name the newer one: `compare with newer line path:line | ... (it may replace this one, or both may be true)`, `results[].compare_with` in the data. The calling agent judges.

Writing (`memory_append`): the line is saved as before. `possible_updates` names each older line of that file it replaces (`grade: "new_value"`) or may replace (`grade: "check"`), with the exact `memory_supersede` arguments in `supersede_with`. `memory_supersede` used to refuse a fact already in the file; it now reuses the plain line just saved and moves it into the chain, so closing the old line is one call and nothing is repeated. The line keeps its topic key. When several old lines piled up, each call works in turn: the first links the new line into the chain, the others only close their old line against it, so several closed lines can share one `superseded_by:` while the new line's `supersedes:` names the first (the tidy job already writes this shape). (Two old lines with different keys cannot share one successor. The second call is refused on any day; until 26 December it was refused only on the day the new line was written, and wrote the fact a second time after that.) Only the same file is checked at write time. Search checks across files.

A fact can go back to an earlier value: `memory_append` used to skip a line whose text matched a closed one as a duplicate, so the file kept the wrong value. Now only current and planned lines count as duplicates. The exception is the same words saved and closed on one day, which would give two lines one id: that line is still skipped, and the reply names the current line and says what to do.

**After deploying**, every line's embedded text has changed, so the whole memory is embedded again. The Worker's reconcile pass does this by itself, a bounded number of lines at a time, or `npm run reindex` does it at once. Old vectors answer until their file is done. Changing a file's description now re-embeds that file.

## The outdated check

`gradeUpdate` and `findUpdates` in `src/core/retrieval/updates.ts`, and the proof for folding in `same-words.ts`. No model. It gives one of three answers.

**Why it changed, twice.** Three reviews in a row found false alarms of kinds I had not thought of. After facts that add up, and then a rule and its exception, I made the default "do not fold" and wrote here that a difference nobody foresaw means no fold. That was wrong. The check still compared stemmed words after dropping small ones, so "costs 29 pounds" and "costs 12 pounds to make", or "the bus to work" and "the bus from work", looked identical: the difference was thrown away before anything could object to it. The third review folded 7 of 7 such pairs.

The cause each time was one comparison doing two jobs. Finding lines that may be about one thing has to be loose. Proving that they say the same has to be strict, and nothing built on the loose comparison can be. So they are now apart. The loose comparison only chooses pairs worth a `check`. Folding needs a second comparison, on the raw text, that drops nothing.

**`new_value`**: search folds the older line. Every word and every sign of both lines must agree, in order, but for one difference:

- one value of the same kind (money, percentage, duration, count), standing right after a verb that gives one value at a time ("is", "costs", "takes", "holds"). Not after "pays" or "includes", and not a value that names a thing ("the 40 litre bag", "bus 12");
- a clock time, only when the newer line says "now" or tells the change. Otherwise it may be the next bus;
- a day, only when the newer line tells the change ("moved to 9 June"). Otherwise it may be the next fire drill;
- "not" after "is", "can" and the like, or "no longer";
- one status against another that rules it out ("open", "closed"), right after "is".

Three things may differ besides: "now" and "currently", a "The" in front, and the capital of the first word. One other shape counts: "the rent is 900" with "the rent went up to 950" or "we raised the rent from 900 to 950". The line must also say which thing it means (not "it", "her rent", "one of the lamps"), and the two lines must not stand under two headings or in two shared files.

A test puts each of 61 small words and signs at every place of either line in five folding pairs: none may still fold. It found two gaps in the first version of the proof ("the rent is at 900 pounds" was taken for "is 900 pounds"), now closed.

Two current lines with the same `key:` are always `new_value`, whatever their words; two different keys never pair.

**`check`**: both lines stay in place and the older names the newer. The lines agree but for small words, or fail another point above; or the newer line has a word of change ("now", "raised to") and says something more; or only a name differs. **A name is never more than `check`**, because whether a slot holds one name ("the podcast host") or several ("her brother", "our advisor") is knowledge of the world. When both the holder and the thing differ ("Dana manages the Harlow account", "Ivo manages the Penrose account"), there is no pair.

**No pair**: everything else, including a plain exception without a word of change. Lines about two people or two projects, lines that say "also", another payment or call, and prices in two currencies are left apart. These rules use word lists and will have gaps. A gap there costs a `check` note or a missed note, not a hidden line.

In every case one line must be clearly newer. Same-day lines are left alone in search. `memory_append` takes the new line as the newer one, unless its `from:` is before the old line's start. An `[inferred]` line never casts doubt on a `[stated]` one.

**What folding still gets wrong.** Two facts written in exactly the same words cannot be told from an update: "the lamp costs 20 pounds" and "the lamp costs 45 pounds" for two lamps, or a shelf's width and its height both written "the shelf is ... cm". I wrote 12 such pairs and 6 are folded. The older line is then not a result of its own, but it is always printed under the newer one. A repeated measurement is folded under the latest, which is usually wanted.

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

How to read the rows: the recency and three rerank rows, like the bold ones, use the described text; the rest use the v2 text. The rows on embedding text (alone, first, path, aliases) and "no query instruction" also used the rescaled cosine, whose own row is 0.681. These runs came from throwaway scripts that embedded the corpus in their own batches, did not fold, and ran before the last edits, so the shipped code's dev row (0.792 / 0.598 / 0.669) is not the same as the 0.764 here. Other rows tried and dropped: taking the better of two vectors per line (0.639), squashing the reranker's score with a sigmoid before blending (0.708 to 0.750), description after the text (0.736).

Against what I expected:

1. Half right. Score fusion alone gave two to three queries and brought paraphrases level with dense.
2. Too low. On test, `also` added more than rerank did.
3. Gating did beat reranking everything (0.722 against 0.694), but blending beat both, and dev is too small to be sure.
4. Wrong, and the most useful experiment. The description was the largest single gain. My guess at why: "the CTO" or "the pharmacy chain" is often in the description and not in the line.
5. and 6. Held at first, at a price in false alarms that three reviews showed. With only proven pairs folded, both mostly fail: see the results.

`also`, on dev, was combined three ways: best of the phrasings, plain mean, and a mean in which the user's words count double. With the described text the last did best (recall@5 0.903, MRR 0.801, against 0.875 and 0.833). With the v2 text, "best of" had done better (0.944). **I had seen the dev gold labels before writing the dev phrasings, so dev only chose the formula and says nothing about the gain.**

## Results (test split, 81 queries, 26 December 2026)

From `bench/results/latest.md`, first run from an empty embedding cache. Every v2 row is the same as before. Folding fewer lines left every test recall@5 below as it was. It lowered MRR and nDCG@10 by up to 0.013 when the grades came in and by up to 0.004 more with the word for word proof, because more older lines take a place of their own.

**These rows move with batching.** The local model is quantised, so a line's vector depends slightly on which lines are embedded with it. With the earlier check, the same code gave v3 hybrid 0.858 as the benchmark runs it, and 0.833 (MRR 0.738 and 0.754, paraphrases 0.797) with two other batchings. v2 hybrid stayed at 0.667 in all three, "v3 hybrid + also" at 0.932. Read v3 hybrid as 0.83 to 0.86.

| System | recall@5 | MRR | nDCG@10 | Paraphrase recall@5 (37) |
|---|---|---|---|---|
| v2 hybrid | 0.667 | 0.626 | 0.649 | 0.405 |
| v2 hybrid + rerank | 0.802 | 0.692 | 0.726 | 0.676 |
| v3 lexical (no model) | 0.660 | 0.603 | 0.615 | 0.378 |
| v3 lexical + also | 0.846 | 0.748 | 0.786 | 0.784 |
| **v3 hybrid (default)** | **0.858** | **0.752** | **0.785** | **0.851** |
| v3 hybrid + also | 0.932 | 0.856 | 0.880 | 0.986 |
| v3 hybrid + rerank | 0.883 | 0.802 | 0.826 | 0.892 |

Unmarked updates, 17 test queries:

| System | Current at 1 | Current in top 5 | Stale in top 5 as its own result | Stale shown under the newer line |
|---|---|---|---|---|
| v2 hybrid | 0.529 | 0.941 | 0.882 | none |
| v3 lexical | 0.529 | 0.882 | 0.824 | 0.118 |
| v3 hybrid | 0.471 | 0.941 | 0.765 | 0.118 |
| v3 hybrid, graded check that skipped small words | 0.471 | 0.941 | 0.647 | 0.235 |
| v3 hybrid, first check with one answer | 0.647 | 0.941 | 0.412 | 0.471 |

**This is the price of a check that can be trusted, and it is high.** The old value is still in the top 5 for 76 percent of these queries (88 in v2, 41 with the first check), and the current line comes first less often than in v2 (8 of 17 queries against 9). In 2 of the 13 the old value carries a "compare" note; in the other 11 the reader gets no warning. **So this weak spot is mostly not fixed on the read side.** The updates with no pair are reworded ones, and no rule on words will find those safely. What is meant to stop them is the write side: `memory_append` names the old line at the moment the agent knows the fact changed, and `key:` makes the pair certain. How often agents act on that has not been measured.

Where v3 hybrid is worse than v2 hybrid on test: alias queries (recall@5 0.875 against 1.000, MRR 0.893 against 1.000) and MRR on entity queries (0.620 against 0.733) and multi-hop queries (0.622 against 0.646). These groups have 8 or 9 queries each.

## False alarms

Lookalikes are pairs of true lines. "Folded" hides one under the other; "to check" leaves both in place with a note.

| Labelled pairs | First check: called outdated | Now: folded | Now: to check |
|---|---|---|---|
| First 158 (up, no, cue): 90 lookalikes | 1 | 0 | 1 |
| Facts that add up (add, add2): 61 lookalikes | 3 | 0 | 3 |
| Exceptions, holders, relatives, hidden differences (exc, own, fam, dif): 32 lookalikes | **31** | 0 | 15 |
| Written after the graded check (new): 30 lookalikes | 21 | 0 | 14 |
| Small words, from the third review (raw): 36 lookalikes | not run | 0 | 18 |
| Small words, written after the word for word proof (last-no): 40 lookalikes | not run | **0 on the first run** | 6 |
| Two facts in exactly the same words (last-same): 12 lookalikes | not run | **6** | 5 |
| All 100 updates | 84 caught | 31 | 51, and 18 missed |

The graded check that skipped small words folded 16 of the 36 "raw" pairs, 5 of the 40 "last-no" pairs, 7 of the 12 "last-same" pairs and 52 of the 100 updates. The 21 updates lost to folding all moved to `check`; none became a miss. The benchmark's precision for `new_value` falls from 1.000 to 0.810 on test because the pairs that cannot be told apart are now in the set.

| Elsewhere | Result |
|---|---|
| All 430 current lines of the corpus | 10 folded, all in the gold labels (8 of them conflicts that share a `key:`, so paired by rule and not by skill); 6 to check. By my reading 1 of the 10 is a false alarm: retention "across all cohorts" (31 percent) against "for the v2 beta cohort" (36 percent), two facts with one key |
| Marked updates with their history and keys ignored | 5 of 44 `new_value`, 13 `check`, 26 not paired (21 of 44 paired with the first check) |
| Unmarked update pairs in the corpus | dev 3 of 6, all `check`; test 4 of 17, 2 of them `check` |
| Gold line of a retrieval query folded away | 0 of 117 queries, every v3 system |
| Current line of a stale query folded away | 0 of 59 queries |

## Read these numbers with care

- The test split was looked at in v2, and the README quoted its weak spots, which chose this work. It is not held out.
- I wrote the labelled pairs and the check, all 401 pairs but the 36 from the third review, and changed the check after seeing each set but the last. Only first runs say anything about new wording: 0 of 45 lookalikes (first version, test half), 10 of 26 (facts that add up), 31 of 32 (the first check on pairs aimed at its weak point), 3 of 30 (the graded check), 16 of 36 (the graded check on small words) and 0 of 40 (the word for word proof on small words). A low rate has been flattering before, because I had not thought of the kinds that came later. What is different now is that a missing word in a list makes the proof fail instead of pass. The exceptions are the short lists of what may differ, and lines in the same words.
- The corpus run was used to fix the check twice, so its counts are not held out.
- The test phrasings for `also` were written from the query text, without the test labels. But I knew the file names, the dev labels and the README, and some phrasings use names learnt there. Treat the "+also" rows as what an agent that already knows the memory gets, not a new one.
- The verb list for `new_value` is short on purpose. A missing verb costs a fold, never a false one.
- "The app is now written in Kotlin" does not pair with "the app is written in Swift": "now" may add a second one. "Our accountant is Dana" after "our accountant is Ivo" does not pair either: one shared word is too little.
- `possible_updates` with `grade: "check"` is often wrong by design. Its text says that both lines may be true and to close the old line only if the fact changed.
- The description gain needs descriptions that say what a file is about. Files with the "TODO" placeholder get none of it.
- The reranked rows use the local int8 copy of the model. None of the v3 rows has been run on Cloudflare.

## CPU

**The word for word proof adds no cost that shows.** Four runs before (commit 6bee3b8) and four after, taking turns, on a busy machine: first after a write 74.6, 73.7, 74.7, 50.5, then 69.3, 73.4, 63.4, 47.7; cached 1.4, 1.5, 1.6, 1.1, then 1.3, 1.2, 0.8, 0.9; hybrid cached 1.9, 1.7, 1.7, 1.2, then 1.8, 1.7, 1.1, 1.2; append 3.8, 3.7, 3.4, 2.3, then 3.6, 3.2, 2.2, 2.1. The unchanged `memory_write` took 25.2, 30.0, 31.4, 18.9, then 29.8, 28.7, 25.0, 18.8. Compare within this set only: the machine was slower than for the figures below.

The graded check costs about the same as the one before it. Same script, one run before and two after: first after a write 47.3, then 49.2 and 52.0; cached 0.8, then 0.8 and 1.0; hybrid cached 1.2, then 1.1 and 1.5; append 2.2, then 2.1 and 2.2.

`node scripts/cpu-search.ts 60`, Node 22 on a shared, busy 4-core machine, medians in ms of CPU time, one figure per run. "Before" is commit 4155ed9 with the same script. The hybrid rows stub the models and the vector index, which run outside the Worker.

| Call | Before | After |
|---|---|---|
| Search, first after a write | 46.6, 47.8, 60.2, 47.6, 48.5 | 47.5, 49.3, 54.5, 55.2, 53.6 |
| Search, cached | 0.5, 0.7 | 0.7, 0.9 |
| Search, cached, 3 phrasings | not available | 1.2, 1.4 |
| Hybrid search, cached | 0.6, 0.7 | 1.1, 1.4 |
| Hybrid search, cached, 3 phrasings | not available | 1.4, 1.6 |
| `memory_append` of one line | 1.3, 1.4 | 2.1, 2.3 |
| `memory_write` of 61 KB (not changed) | 17.6, 18.5, 19.1, 20.5, 21.0 | 26.9, 20.6, 19.7, 21.8, 20.6 |

A cached search or an append costs up to about 1 ms more. The first search after a write may cost a few ms more; the unchanged `memory_write` moved as much between runs, so this machine cannot say. That first search was far over the free plan's 10 ms before and still is. None of this was measured on Workers, where v2's cached searches took 4.1 ms (lexical) and 5.2 ms (hybrid), several times the Node figure, so the added cost may be larger there too. The outdated check looks at the first 60 results only and analyses each line once per snapshot.
