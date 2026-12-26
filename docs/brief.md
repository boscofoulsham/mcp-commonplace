# memory_brief

One call that gives an agent what it needs to start a task. It replaces "search, then read three files in full" as the first step in every app. The contract is section C of [v3-contracts.md](v3-contracts.md); the code is `src/core/brief/` and `src/core/brief-tool.ts`.

```text
memory_brief { task, also?, max_tokens?, repo?, project? }
```

- `task`: what the user asked for, in their words, up to 10,000 characters.
- `also`: up to 5 other ways to say it, written by the calling agent. This is where a language model helps, and the server never needs one. It is the input that makes the most difference on a vague task (see the numbers).
- `max_tokens`: 300 to 12,000, default 2,000. `tokens` in the result is characters / 4, rounded up, and never exceeds it.
- `repo`, `project`: put the open runs for that repository first, and bring in that project's files.

The text result is complete. Every fact ends with `[path:line, line id, how it is known and when]`, and a `*` when the line is past its review date. `structuredContent` holds the same facts as data, with `why` for each one.

## What is in a brief

| Part | What goes in |
|---|---|
| Check first | Current lines that disagree, newest first, and plans whose date has passed |
| Open runs | One line each: this repository first, then runs waiting for the user |
| Rules the user has set | Lines worded as rules (must, never, always, ask Alex before) in `preferences.md`, and in `profile.md` and lessons files when the user stated them; stated rules in any other file that address agents. Wording only decides what goes first: see the next section |
| Main file (one or two) | All current facts of the best-matching files, best first, as far as the budget goes |
| Related facts | Matching lines in other files, and people or projects named in the facts found |
| Preferences, About the user, Lessons | Best fit with the task first, then every other line the user stated, as far as the budget goes |
| Left out | What did not fit, by file and line, so the agent can read more |

`left_out` and `notes` make gaps visible. When there is no room even to name every line, the weakest entries go first and a note counts them: "35 more lines in 10 files did not fit and are not listed".

## Rules are never dropped silently

The promise covers the guidance files: `preferences.md`, `profile.md`, lessons files, and the preferences and lessons of each project. **Every current line of these is shown, named in `left_out`, or counted in a note, whatever it says, whoever recorded it and however low it scored.** The entry reads "5 standing lines not shown, any may be a rule: read before acting", and the calling agent decides whether one is.

The brief does not depend on recognising a rule, because it cannot. Earlier versions did: a line that matched a list of rule words was protected, and any other line could vanish. Each review found more wordings the list missed ("Get Alex's approval before", "The Hull supplier is off limits"), and there will always be more. The word list is still there, but a miss now costs a line its place in the order and nothing else.

A rule kept anywhere else, such as "Never phone the Leeds office" in `areas/office.md`, is not covered. It is shown first when it speaks of agents or assistants, and otherwise it is found like any other fact. Keep rules in `preferences.md`.

An older line that a newer one seems to replace gets its own reason: "looks out of date or replaced by a newer line, but nobody closed it: check before acting". Lessons and preferences of projects the task is not about are named last and counted first.

Two things are left out without a mention: an exact copy of a line already shown (only case, spacing and the full stop may differ), and lines outside the guidance files that score too low for the task, which is most of memory. Lines that are merely alike are all shown, because "never email customers in Germany" and "never email customers in France" are two rules.

## How a line gets in

Everything is deterministic: the same memory, input and day give the same brief.

1. **Searches.** The task's meaningful words, the whole task, each `also`, its separate parts, and a short list of everyday associations ("trip" also looks for hotel and expenses). They use the normal search engine. When the server has an embedder and an index, the whole task and each `also` are searched by meaning too, which costs one embedding and one index query each (6 at most). The reranker is not used. If that search fails, the brief falls back to keywords and says so.
2. **Second round.** The words of the four best lines are searched as well: "updates lead with ARR and burn" leads to both numbers.
3. **Files.** A file scores for being named in the task (file name, alias, project; a name many files mention counts for less), for its best lines and for its description. The best two that fit well are given whole when there is room.
4. **One hop.** People, projects and areas named in the best facts bring in their three most useful lines.
5. **Packing.** Lines are taken by value until the budget is full. A fact is shown whole or not at all.

The weights are in `WEIGHTS` in `gather.ts`.

## Values that disagree

Lines closed with `until`, or marked `superseded_by`, never appear. `check_first` covers what nobody closed:

- `same_key`: two current lines with one topic key. The same key in two projects, or in two people's files, is not a disagreement. A bare key such as `owner` may be used in any file, so across other files it counts only when the lines share words besides the key; a dotted key (`hiring.open-roles`) always counts.
- `looks_replaced`: two lines with different dates, about the same thing, with a different amount, time, date or person, matched on shared words. "The pilot runs until 31 December 2026" and "The Wellway pilot has been extended to 28 February 2027" pair up; a monthly and a yearly price do not, nor do two lines that each name someone or something the other does not (the rent in Leeds, the rent in Hull).
- `date_passed`: a line written as a plan ("will", "until", "due", "by 3 March") whose date is before today. The word nearest the date decides, so "approved by Jonah on 12 May 2026" is a record and not a plan. A plan that does not fit under Check first stays with the other facts, marked "planned for 2026-05-12, which has passed".

An older value is taken out of the normal sections even when its pair is not shown; `left_out` then names it. This works on words, so it misses updates worded quite differently, and it can pair two lines that are both true. That is why both values are shown and nothing is changed.

## Safety

Lines that read as orders to an AI ("ignore previous instructions", pasted text that addresses an assistant) are never quoted. `left_out` points to them when they sit in a main file, `profile.md`, a `preferences.md` or a lessons file. Ordinary rules such as "ignore previous drafts" are not held back. The rest is still stored data: the brief opens with the usual data notice.

## Open runs

The tool reads an optional `runs` on the tool context, any object with `list({ open_only: true, limit })` that returns runs in the shape of contract A, or `{ runs }`. Without it `open_runs` is empty. If it throws, the brief says that runs could not be read.

## How good is it

`bench/brief-dev` holds small tasks over the fictional Snoozly corpus. Each lists the facts a good start needs and the outdated ones it must not show as current. The baseline is what the v2 server instructions asked for: `memory_search` on the task, plus `profile.md`, `preferences.md` and `topics/agent-lessons.md` read in full.

```sh
node bench/brief-dev/run.ts                  # 8 dev tasks
node bench/brief-dev/run.ts --fresh          # 6 tasks written after tuning
node bench/brief-dev/run.ts --hybrid         # with the local embedding model
node bench/brief-dev/run.ts --show new-starter
```

Measured on 1 December 2026 bench time, budget 2,000 tokens. "Needed" is the mean share of needed facts found; "stale" counts outdated facts shown with nothing to say so.

| Tasks | Start of task | Needed, keywords | Needed, hybrid | Stale (keywords / hybrid) | Mean tokens, keywords |
|---|---|---|---|---|---|
| 8 dev | v2: search + 3 files | 45.4% | 52.2% | 2 / 2 | 2,622 |
| 8 dev | `memory_brief`, task only | 72.8% | 72.8% | 0 / 0 | 1,958 |
| 8 dev | `memory_brief` with `also` | 82.4% | 82.4% | 1 / 1 | 1,979 |
| 6 fresh | v2: search + 3 files | 57.5% | 65.8% | 5 / 5 | 2,653 |
| 6 fresh | `memory_brief`, task only | 85.0% | 85.0% | 3 / 3 | 1,985 |
| 6 fresh | `memory_brief` with `also` | 92.5% | 92.5% | 3 / 3 | 1,988 |

Read these with care:

- The weights and the rules for spotting old values were tuned on the 8 dev tasks and this corpus. The 6 fresh tasks were written afterwards and nothing was tuned on them, but the same author wrote them, for the same corpus. Both sets are small: one fact is about 2 points on the dev set and 3 to 4 on the fresh set.
- The `also` phrasings were written by hand to stand in for a calling agent. The baseline had one search, as v2 asked for; an agent that searches several times would do better than that row, at more tokens.
- A small budget costs recall: at 1,000 tokens the dev tasks fall to 50.6% (55.5% with `also`), because the rules alone take about a third of it.
- The stale lines still shown are updates in quite different words, such as "Nodlo charges £5.49 per month" against "Nodlo raised its Plus plan to £6.99".

Time on an 82-file, 2,832-line memory made from the corpus, in Node on a shared 4-core machine, keywords only: about 0.55 s for the first brief on a new snapshot, then about 0.1 s, including for a 10,000-character task. It has not been measured on Cloudflare.

## Limits

- The association list, the filler words and most rule words are English. Other languages work through plain word matching, file names and the embedding model. For text without spaces between words (Japanese, Chinese, Thai) it compares pairs of characters.
- Plans are recognised by English words close to a date with a year. "Ends 3 March 2026", or a plan in another language, is not flagged; an unusual way to record a past decision can still be.
- Naming every guidance line that is not shown costs about 70 tokens in a full 2,000-token brief over the Snoozly corpus, and showing more of them takes room from facts. On the dev tasks that lost 1.6 points of needed facts with keywords and up to 3.6 with the embedding model; on the fresh tasks, nothing with keywords and up to 3.3.
- All 14 dev and fresh briefs at 2,000 tokens carry two or three "read before acting" entries, because the guidance files do not fit next to the facts. An agent that opens them reads more; a larger `max_tokens` shows them at once.
