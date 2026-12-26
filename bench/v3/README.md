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
| `score-queries.ts` | Scores `memory_search` of any source tree on the queries |
| `score-sessions.ts` | Scores session saving, server only or from an agent's saved runs ([rules](sessions/README.md)) |
| `agent-kit.ts` | What an agent gets for each test task in four conditions, and blind judging |
| `ask.ts` | One read-only tool call for an agent that does a task with the memory tools, with its size logged |
| `harness.ts` | Runs the real tool handlers of a tree over an in-memory store with a fixed clock |
| `results/` | Totals only. Never add per-item results: the people who tune read this repository |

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

## Running it

`<tree>` is a checkout of this repository with `node_modules`; each script loads the tool handlers from there, so one script scores every version. Hybrid uses the local embedder, from `.cache/models` when it is there; the first download needs the network (behind a proxy, `NODE_USE_ENV_PROXY=1`).

```bash
# Search: both modes, dev and test apart
node bench/v3/score-queries.ts <tree> --out bench/v3/results/<name>

# Saving, server only (needs memory_save_session)
node bench/v3/score-sessions.ts server <tree> --out bench/v3/results/<name>-sessions-server

# Saving, whole path: one run file per session, all in one folder outside the repository
node bench/v3/score-sessions.ts start <session id> --run <runs>/<session id>.json     # prints what the agent gets
node bench/v3/score-sessions.ts tools <tree>                                          # the tools it may call
node bench/v3/score-sessions.ts call <tree> <tool> --run <file> --input '<json>'      # each call it makes
node bench/v3/score-sessions.ts judge <runs> --out <folder>                           # lines to match by meaning
node bench/v3/score-sessions.ts score <runs> --verdicts <folder>/verdicts.json

# Tasks: four conditions, blind
node bench/v3/agent-kit.ts prompts --tree <v3 tree> --v2-tree <v2 tree> --out <folder>
node bench/v3/agent-kit.ts judge --out <folder>
node bench/v3/agent-kit.ts tally --out <folder>

# Tasks with the tools: the agent runs these itself, in place of the background in its prompt
node bench/v3/ask.ts <tree> about
node bench/v3/ask.ts <tree> <tool> --log <file> --input '<json>'
```

Rules the scripts follow:

- **Search.** Default settings and limit. `also` is never sent: it would measure the caller's rephrasing as well. `temporal` queries are sent with `include_history`, chosen by type. Recall and MRR count ranked hits only; a gold line whose words can be read only inside a note counts as "shown", and one that a note merely points to does not. An old line is "without a note" when its own entry names no gold line, wherever else the newer line appears.
- **Tasks.** The v2 condition searches once, for the task's own words without function words. A real agent would pick better terms and search again, so read that row as the floor of the v2 way. The brief gets the task alone, without `also`. Agents answer without tools; `ask.ts` is for the second run, with them.
- **Saving.** Lines that are not word for word a listed item wait for a judge; until then the report says it is not final. The server-only mode also shows how often the answer named the old line, since the server leaves that decision to the agent.
- Keep run folders outside every checkout and shared folder, and `private/key.json` away from agents and judges.

## Known flaws

Found when the scorers were first run, on 26 December 2026. No gold, query or world text was changed.

- **13 of the 47 world files, 169 of the 480 lines, are at paths the server does not accept** (`projects/latch/log.md`; it takes only `overview.md`, `profile.md`, `preferences.md`, `index.md` and `<project>.md` straight under a project). No version can read or search them. The scripts load them under `topics/` instead (`projects/latch/topics/log.md`), for every version alike, and the query report also gives the figures with the files left in place. Files of three sessions (`site.md`, `prices.md`) are moved in the same way. This was decided after a first v2 run, which is how it came to light.
- `q83` (test) has a second right answer in another file that is not listed as gold. `q41` and `q68` (test) have unlisted lines that answer them in part.
- No test session has a `merge` fact; the only one is in dev.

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
