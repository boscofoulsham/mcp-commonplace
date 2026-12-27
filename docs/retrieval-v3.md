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
- **A project's folder name counts as a name of the files in it** (`projectNameOf`), unless the file's name already says it. "Alpha budget" used to rank `projects/beta/overview.md` first, because nothing said that `projects/alpha/overview.md` is about Alpha. The folder name has the weight of the file's own name in the keyword index, and stands before it in the embedded text and in what the reranker reads. The brief uses it as a name of the file too.
- **`also`** on `memory_search`: up to 4 other phrasings from the calling agent. All are embedded in one call, each costs one more vector query. The user's own words count 1, each phrasing 0.5. Extra phrasings can lower the order of answers to multi-hop questions, which need two lines at once: on the 8 in the test split MRR went from 0.875 to 0.560 with keywords only, and from 0.604 to 0.551 with embeddings.
- **Rerank blends** instead of replacing: half the reranker's score, half the fused score. Still opt-in.
- **Similar lines name each other.** When two current lines may be an old and a new value of one fact, both stay in their ranked places as full results. Each carries a note: `similar line, newer: path:line (at date); compare before relying on this`, or `older` on the other one. In the data it is `results[].compare_with`, a list of `{ age, path, line, text, tag, from, at, line_id }`, newest first and 5 at most. When the other line is not among the results, the note quotes it. The calling agent judges.
- **Search never hides, folds or moves a line because of its wording.** One fold is left: two current lines with the same `key:` in the same file, which is the conflict the README documents and `memory_append` refuses to create. The newer takes the better place, the older is shown under it: `older line with the same key in this file: ...`, `results[].older_same_key`. The newer line is looked up in the whole file, so an old value is never shown without it, also when the new one is in other words than the query.
- **A model that does not answer costs a few seconds, not the search.** After 4 seconds without the embedder and the vector index, or without the reranker, search goes on without them, and `degraded` says which one did not answer.
- **A line's status is the one on the date asked about.** A planned change reads "current until 2026-12-20, then L36f868cd" on the old line and "not current: starts 2026-12-20" on the new one, and "superseded by" only from that day on.

Writing (`memory_append`): the line is saved as before. `possible_updates` names each older line of that file that it may replace, with the exact `memory_supersede` arguments in `supersede_with`. `grade` is always `"check"`: the text says that both may be true, that the agent decides, and to do nothing if they are. `memory_supersede` always writes the new line in the old line's place, dated today, or closes the old line against the new text if that stands under the same heading already. It leaves every other line alone, also one with the same words: under another heading they can be about something else. `supersede_with` names the line just saved in `stored_line_id`; that line then takes the old one's place, so closing the old line is one call and nothing is repeated. If it stood under another heading it moves, and the reply says from where. The line keeps its topic key. When several old lines under one heading piled up, each call works in turn: the first links the new line into the chain, the others only close their old line against it, so several closed lines can share one `superseded_by:` while the new line's `supersedes:` names the first (the tidy job already writes this shape). (Two old lines with different keys cannot share one successor. The second call is refused.) Only the same file is checked at write time. Search checks across files.

A fact can go back to an earlier value: `memory_append` used to skip a line whose text matched a closed one as a duplicate, so the file kept the wrong value. Now only current and planned lines count as duplicates. The exception is the same words saved and closed on one day, which would give two lines one id: that line is still skipped, and the reply names the current line and says what to do.

**After deploying**, every line's embedded text has changed, so the whole memory is embedded again. The Worker's reconcile pass does this by itself, a bounded number of lines at a time, or `npm run reindex` does it at once. Old vectors answer until their file is done. Changing a file's description now re-embeds that file.

## The check for similar lines

`gradeUpdate` and `findUpdates` in `src/core/retrieval/updates.ts`. No model.

| Two current lines, one clearly newer | Answer |
|---|---|
| Same `key:`, same file | `same_key`: search folds the older |
| Same dotted key (`app.launch`), two files | `check` |
| Same plain key (`birthday`, `budget`), two files | the key is ignored, the words decide |
| Two different keys | no pair |
| The words suggest one fact with another value | `check` |
| Everything else | no pair |

**`check`** is a question to the calling agent, never a statement. The words suggest it when the lines share their subject and differ in one value (money, percentage, time, date, duration, count), one status, a yes or no, or a name in the same slot. Small words are skipped, so "the bus to work" and "the bus from work" pair up. They are both shown, so that costs a comparison. A rule and its exception ("4 pounds", "9 pounds for express"), lines about two people or two projects, lines that say "also", another payment or call, and prices in two currencies are left apart. These rules use word lists and will have gaps, in both directions.

Same-day lines are left alone in search, because neither is the newer. `memory_append` takes the new line as the newer one, unless its `from:` is before the old line's start. An `[inferred]` line never casts doubt on a `[stated]` one. Lines over 400 characters are compared by key only.

**Why it no longer folds on wording.** Every earlier version did, and four reviews in a row found true lines that it hid:

1. One answer, from shared words: folded facts that add up, then rules and their exceptions.
2. Two grades, with "do not fold" as the default: still folded "costs 29 pounds" under "costs 12 pounds to make", because small words were dropped before the comparison.
3. A second comparison, word for word, that dropped nothing: 0 false folds in 40 pairs written to break it. But two lamps described in the same words still looked like one.
4. All of them trusted `key:` in any file. Tomas's birthday and Greta's, both `key:birthday` in their own files, became one fact, and a question about Tomas was answered with Greta.

The failures were never the same, which is the point. A hidden true line is a wrong answer that the reader cannot see, and words alone cannot rule it out. A needless note is a moment's reading. So the code that tried to prove an update is gone, and the reader gets both lines.

**What this gives up.** An old value nobody closed is again a result of its own, at whatever rank it earns. The note is only as good as the check, and it cannot see reworded updates: "Farid likes news by phone" and "Farid asked for everything in writing" need a reader who understands them.

**What the one fold can still get wrong.** A file about several people that uses a plain `key:birthday` for each of them has a same-key conflict in the meaning of the README, and search folds it. `memory_append` refuses the second line, so only hand-edited or imported files can get there. Use a dotted key per person.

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
5. and 6. Held at first, at a price in false alarms that four reviews showed. 6 is given up: nothing is folded on wording. 5 holds for the note, with many needless ones.

`also`, on dev, was combined three ways: best of the phrasings, plain mean, and a mean in which the user's words count double. With the described text the last did best (recall@5 0.903, MRR 0.801, against 0.875 and 0.833). With the v2 text, "best of" had done better (0.944). **I had seen the dev gold labels before writing the dev phrasings, so dev only chose the formula and says nothing about the gain.**

## Results (test split, 81 queries, 26 December 2026)

From `bench/results/latest.md`. "v2" rows run the v2 pipeline and the v2 embedded text, and are the "before". Giving up folds on wording moved the v3 rows by at most one query: v3 hybrid went from 0.858 to 0.846 recall@5 and MRR from 0.752 to 0.751. Older lines now take places that folded ones did not, though one query is also within the batching noise below.

**The folder name of a project moved little here**, as expected: only 4 files of the corpus (28 of 515 embedded texts) have a name that does not say their project's folder, and the queries are older than this change. On test, v3 lexical and v3 hybrid kept their recall@5 and MRR. v3 hybrid + rerank lost one query of recall@5 (0.883 to 0.870) and gained MRR (0.802 to 0.813). On dev, v3 hybrid went from 0.598 to 0.607 MRR, and with rerank from 0.792 to 0.806 recall@5. All of this is within a query or two. The case it is for is covered by tests.

**These rows move with batching.** The local model is quantised, so a line's vector depends slightly on which lines are embedded with it. With the earlier check, the same code gave v3 hybrid 0.858 as the benchmark runs it, and 0.833 (MRR 0.738 and 0.754, paraphrases 0.797) with two other batchings. v2 hybrid stayed at 0.667 in all three, "v3 hybrid + also" at 0.932. Read v3 hybrid as 0.82 to 0.86.

| System | recall@5 | MRR | nDCG@10 | Paraphrase recall@5 (37) |
|---|---|---|---|---|
| v2 hybrid | 0.667 | 0.626 | 0.649 | 0.405 |
| v2 hybrid + rerank | 0.802 | 0.692 | 0.726 | 0.676 |
| v3 lexical (no model) | 0.660 | 0.603 | 0.615 | 0.378 |
| v3 lexical + also | 0.846 | 0.748 | 0.786 | 0.784 |
| **v3 hybrid (default)** | **0.846** | **0.751** | **0.785** | **0.824** |
| v3 hybrid + also | 0.932 | 0.855 | 0.880 | 0.986 |
| v3 hybrid + rerank | 0.870 | 0.813 | 0.834 | 0.865 |

Updates recorded with `memory_supersede`, 25 test queries: the current line comes first for 0.920 with v3 hybrid, 0.800 with v2 hybrid, and neither shows an old one.

Unmarked updates, 17 test queries:

| System | Current at 1 | Current in top 5 | Stale in top 5 | Stale in top 5 without a note |
|---|---|---|---|---|
| v2 hybrid | 0.529 | 0.941 | 0.882 | 0.882 (v2 has no notes) |
| v3 lexical | 0.471 | 0.882 | 0.941 | 0.706 |
| **v3 hybrid** | **0.412** | 0.941 | 0.882 | 0.647 |
| v3 hybrid + rerank | 0.471 | 0.941 | 0.941 | 0.706 |

**Search does not fix this weak spot.** The old value is in the top 5 as often as in v2 (15 of 17 queries), and the current line comes first less often (7 of 17 against 9). What v3 adds is a note on 4 of the 15. In the other 11 the reader gets no warning, because the update is worded too differently. The version that folded most had 0.412 stale and 0.647 current at 1, and it hid true facts to get there.

What is meant to stop this is the write side: `memory_append` names the old line at the moment the agent knows the fact changed, and `key:` makes the pair certain. How often agents act on that has not been measured.

v3 hybrid is also worse than v2 hybrid on test for alias queries (recall@5 0.875 against 1.000, MRR 0.893 against 1.000) and MRR on entity queries (0.618 against 0.733) and multi-hop queries (0.622 against 0.646). These groups have 8 or 9 queries each.

### In memory_brief and with documents

`memory_brief` uses this retrieval with its own weights unchanged. With the embedding model it finds 74.6% of the needed facts on the 8 dev tasks (71.5% with v2 retrieval) and 88.3% on the 6 fresh ones (85.0%); with `also`, 85.5% (84.0%) and 92.5% (92.5%). With keywords only nothing changed. See [brief.md](brief.md).

With three long transcripts saved, hybrid fact recall@5 stays at 0.852 (0.846 without them), and the per-document cap now applies to every phrasing. See [bench/README.md](../bench/README.md#suite-5-documents).

### Floors in CI

`bench/thresholds.json` guards v3 hybrid (recall@5 0.80, MRR 0.70, nDCG@10 0.74), both `also` rows (0.89 and 0.80), and stale facts (recorded updates: no more than 0.05 leaked and 0.85 current first; unrecorded: current in the top 5 for 0.85). The reranked row has no floor, because a model that fails to download would fail CI.

## False alarms

Lookalikes are pairs of true lines. A false alarm is a needless note on both; neither is hidden.

| Labelled pairs | Updates noted | Lookalikes noted |
|---|---|---|
| First 158 (up, no, cue) | 55 of 68 | 1 of 90 |
| Facts that add up (add, add2) | 9 of 12 | 3 of 61 |
| Exceptions, holders, relatives, hidden differences (exc, own, fam, dif) | 7 of 8 | 15 of 32 |
| Written after the graded check (new) | 11 of 12 | 14 of 30 |
| Small words, from the third review (raw) | none in the set | 18 of 36 |
| Small words, written later (last-no) | none in the set | 6 of 40 |
| Two facts in exactly the same words (last-same) | none in the set | 11 of 12 |
| All 401 | 82 of 100 | 68 of 301 |

No labelled pair is folded, because none has a key.

| Elsewhere | Result |
|---|---|
| All 430 current lines of the corpus | 6 folded, all labelled conflicts with one dotted key in one file. 10 noted. By my reading at least 1 of the 10 is a false alarm: retention "across all cohorts" (31 percent) against "for the v2 beta cohort" (36 percent), one dotted key in two files. It used to be folded |
| Unmarked update pairs in the corpus | dev 3 of 6 noted; test 4 of 17 |
| Gold line of a retrieval query folded away | 0 of 117 queries, every v3 system |
| Current line of a stale query folded away | 0 of 59 queries |

## Read these numbers with care

- The test split was looked at in v2, and the README quoted its weak spots, which chose this work. It is not held out.
- I wrote the labelled pairs and the check, all 401 pairs but the 36 from the third review, and changed the check after seeing most sets. Only first runs say anything about new wording, and a low rate has been flattering every time, because I had not thought of the kinds that came later.
- The corpus run was used to fix the check twice, so its counts are not held out.
- The test phrasings for `also` were written from the query text, without the test labels. But I knew the file names, the dev labels and the README, and some phrasings use names learnt there. Treat the "+also" rows as what an agent that already knows the memory gets, not a new one.
- "The app is now written in Kotlin" does not pair with "the app is written in Swift": "now" may add a second one. "Our accountant is Dana" after "our accountant is Ivo" does not pair either: one shared word is too little.
- `possible_updates` is often wrong by design. Its text says that both lines may be true and to close the old line only if the fact changed.
- The description gain needs descriptions that say what a file is about. Files with the "TODO" placeholder get none of it.
- The reranked rows use the local int8 copy of the model. None of the v3 rows has been run on Cloudflare.

## CPU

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

A cached search or an append costs up to about 1 ms more. The first search after a write may cost a few ms more; the unchanged `memory_write` moved as much between runs, so this machine cannot say. That first search was far over the free plan's 10 ms before and still is. None of this was measured on Workers, where v2's cached searches took 4.1 ms (lexical) and 5.2 ms (hybrid), several times the Node figure, so the added cost may be larger there too. The check for similar lines looks at the first 60 results only and analyses each line once per snapshot. The figures were taken with an earlier version of the check, which did the same comparison and a little more.
