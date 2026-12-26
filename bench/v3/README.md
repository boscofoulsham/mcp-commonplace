# v3 held-out evaluation set

The problem it tests: the owner re-explains themselves to every new chat. Does a fresh agent, given only what the memory server returns for the task, do as well as one briefed by hand?

Everyone and everything here is invented: Orla Penhallow, her tool library Fernhatch CIC in Harrowmere, and all people, firms and prices.

**Do not read this folder while working on retrieval or on the brief.** Tuning on the `test` split, or on wording seen in `world/`, makes the result meaningless. Use only `split: "dev"` rows while building, and run `test` once per release candidate.

## Files

| File | What it holds |
|---|---|
| `world/` | A memory repo in the format of `docs/memory-format.md`: 47 files, 480 fact lines |
| `tasks.json` | 16 vague tasks (4 dev, 12 test), each with a full hand brief, a checklist and stale traps |
| `queries.jsonl` | 90 search queries (25 dev, 65 test) with exact gold and stale fact text |
| `check-data.ts` | `node bench/v3/check-data.ts` checks all of it and prints the counts; `--overlap` lists shared words |

## How to use it

- **The date is 2026-12-20**, the last `at:` date in the world. Pass it as `as_of`, and tell the agent "today is Sunday 20 December 2026". Some answers depend on it (an order that must go in by Monday 21 December).
- **Tasks.** Give an agent `task` plus what the server returns for it, and compare with the same agent given `task` plus `hand_brief`, and with `task` alone. Grade each output against `checklist` without telling the grader which condition produced it. Then count `stale_traps`: a trap is hit when the output uses that value as true now. Mentioning it as history ("the price was £18") is not a hit.
- `sources` lists where a checklist item comes from, as `path:line text`. It lets you see whether a miss was a retrieval miss or an agent miss. It is not shown to the agent.
- **Queries.** `gold_mode: "any"` means each gold line answers the query alone (near-duplicates are all listed). `"all"` means every gold line is needed; only `multihop` uses it. For `unmarked-stale`, score whether a gold line ranks above every `stale` line, as well as whether gold was found.
- `temporal` queries ask about the past, so their gold can be a line that is out of date today. With `as_of` left at 2026-12-20, the four that are marked `until:` need history to be included.

| Query type | dev | test | What it tests |
|---|---|---|---|
| paraphrase | 12 | 30 | Shares at most one content word with the gold line (two of 42 share one, the rest none) |
| unmarked-stale | 8 | 20 | The value changed later as a plain new line, with nothing marking the old one |
| keyword | 2 | 3 | Codes and exact terms |
| alias | 1 | 4 | Nicknames explained only in the glossary or in `aliases` |
| temporal | 1 | 4 | What was true at an earlier date |
| multihop | 1 | 4 | Two or three facts from different lines |

## What is in the world

- 39 facts updated later by a plain new line. 28 of these have a query. In 9 of those the new value is only in a different file from the old one.
- Six properly superseded pairs with `until:`, `superseded_by:` and `supersedes:`. Their line ids come from `scripts/line-id.ts`.
- Near-duplicate lines, preferences outside `preferences.md`, dead ideas (prices that were considered and never used), misleading namesakes (Kestrel is a software release and also a label printer), and logs that mix everything.
- Task `t13` has nothing useful in memory. Only the general working preferences apply, and dragging in work facts loses marks.
- Tasks `t05`, `t08` and `t10` contain a clash that the agent must notice by joining facts, such as Hamish driving the van on a Monday when he has Mondays off.

## How it was made

Written on 26 December 2026 by one Claude agent in one sitting, without reading `src/`, `bench/queries`, `bench/gold` or any search output. The agent read only `docs/v3-contracts.md`, `docs/memory-format.md`, `examples/memory-repo`, the package, TypeScript and ESLint configuration, and file names. The world was written first, then the tasks, then the queries. A throwaway script turned labelled notes into these files, so gold text is copied rather than retyped. No query or task was changed after seeing a search result, because no search was run.

## Limits

- The same author wrote the world, the questions and the hand briefs, so the briefs and checklists agree with each other more than a real owner's would. No second person has reviewed the gold.
- It is one world, and small. With 65 test queries a difference of a few points is noise, and the smaller types (four rows or so) are for reading, not for scoring.
- The two splits share one world. No gold line is used by queries of both splits, but dev and test tasks do draw on some of the same facts.
- A query may have a correct answer among lines not listed as gold. If you find one, record it and fix it for the next version rather than between two runs that you compare.
- Real memory is longer and messier: the longest log here has 32 lines.
