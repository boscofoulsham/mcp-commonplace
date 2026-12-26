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
