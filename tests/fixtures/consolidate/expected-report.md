# Memory tidy-up, 9 December 2026

I checked 5 files and 15 current facts (as of commit f0f90f0).

- Facts written more than once: 1
- Facts with two current values: 2
- Facts that may have been updated: 1
- Files and facts past their review date: 4

This pull request changes 4 lines in 1 file. Repeated lines are removed (the git history keeps them) and replaced values are closed rather than deleted. Every change is listed below, and anything not marked as changed is left for you.

## Duplicates

These lines say the same thing more than once. Keeping the best one is usually enough.

1. 3 copies of one fact (the same words, ignoring punctuation and filler)
   - Keeping `areas/snoozly.md:9`: `Snoozly Ltd sells a sleep tracking app for babies!`
   - `areas/snoozly.md:8`: `Snoozly Ltd sells a sleep tracking app for babies.` (this pull request: removed as a copy of areas/snoozly.md:9)
   - `areas/snoozly.md:10`: `Snoozly Ltd sell the sleep tracking app for babies.` (this pull request: removed as a copy of areas/snoozly.md:9)

## Conflicts

These facts share a topic key but have more than one current value, so an agent could pick the wrong one.

1. Topic `snoozly.launch-date`
   - `areas/snoozly.md:11` (2 November 2026): `Snoozly launches on 3 March 2027.`
   - `areas/snoozly.md:12` (1 December 2026): `Snoozly launches on 14 April 2027.`
   - This pull request: the older lines are closed on the day the newest line starts, and point to it.
2. Topic `snoozly.price`
   - `areas/pricing.md:8` (3 December 2026): `The monthly price is 12 pounds.`
   - `areas/snoozly.md:17` (20 November 2026): `The monthly price is 9 pounds.`
   - This pull request: no change. The lines are in different files, so you should choose where the fact belongs.

## Possible updates

These pairs look like the same fact with a new number or date. The newer line may have replaced the older one, but both are still current.

1. `areas/snoozly.md:15` (older) and `areas/snoozly.md:16` (newer)
   - Older: `Snoozly has 12 employees.`
   - Newer: `Snoozly has 15 employees.`
   - This pull request: no change. If the newer line replaces the older one, ask your agent to supersede it so the history is kept.

## Past review

2 facts and 2 files have not been looked at for a while and may no longer be true. They are never changed automatically.

- `areas/old-notes.md:8` `The office lease ends in June.`: areas/ facts are reviewed after 90 days; this line is from 2026-03-02.
- `topics/review.md:9` `Alex reviews investor updates on the first Monday of the month.`: This file's review date (2026-11-01) has passed and this line is not newer than it.
- `areas/old-notes.md`: areas/ facts are reviewed after 90 days; this file was last updated on 2026-03-02.
- `topics/review.md`: This file's review date (2026-11-01) has passed and the file has not been updated since.

---

Made by `mcp-commonplace consolidate` on 9 December 2026. No AI model was used: every finding comes from comparing the text.
