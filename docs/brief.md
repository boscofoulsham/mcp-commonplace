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
| Rules the user has set | Every line of `preferences.md` that says must, never, always, ask first and the like, the same kind of line in `profile.md` and in lessons files when the user stated it, and stated rules in any other file that address agents |
| Main file (one or two) | All current facts of the best-matching files, best first, as far as the budget goes |
| Related facts | Matching lines in other files, and people or projects named in the facts found |
| Preferences, About the user, Lessons | Chosen by fit with the task; the first line of `profile.md` nearly always |
| Left out | What did not fit, by file and line, so the agent can read more |

`left_out` and `notes` make gaps visible. A rule that does not fit is named there with "read before acting". When there is no room even to name every line, the weakest entries go first and a note counts them: "35 more lines in 10 files did not fit and are not listed". Rules are the last to be turned into a count, which takes more files with rules than a very small budget can name.

Two things are left out without a mention: an exact copy of a line already shown (only case, spacing and the full stop may differ), and lines that score too low for the task, which is most of memory. Lines that are merely alike are all shown, because "never email customers in Germany" and "never email customers in France" are two rules.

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

- `same_key`: two current lines with one topic key. The same key in two projects, or in two people's files, is not a disagreement.
- `looks_replaced`: two lines with different dates, about the same thing, with a different amount, time, date or person, matched on shared words. "The pilot runs until 31 December 2026" and "The Wellway pilot has been extended to 28 February 2027" pair up; a monthly and a yearly price do not, nor do two lines that each name someone or something the other does not (the rent in Leeds, the rent in Hull).
- `date_passed`: a line written as a plan ("will", "until", "due") whose date is before today.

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
| 8 dev | `memory_brief`, task only | 74.4% | 74.4% | 1 / 0 | 1,844 |
| 8 dev | `memory_brief` with `also` | 84.0% | 86.0% | 1 / 1 | 1,906 |
| 6 fresh | v2: search + 3 files | 57.5% | 65.8% | 5 / 5 | 2,653 |
| 6 fresh | `memory_brief`, task only | 85.0% | 88.3% | 3 / 3 | 1,959 |
| 6 fresh | `memory_brief` with `also` | 92.5% | 92.5% | 3 / 3 | 1,969 |

Read these with care:

- The weights and the rules for spotting old values were tuned on the 8 dev tasks and this corpus. The 6 fresh tasks were written afterwards and nothing was tuned on them, but the same author wrote them, for the same corpus. Both sets are small: one fact is about 2 points on the dev set and 3 to 4 on the fresh set.
- The `also` phrasings were written by hand to stand in for a calling agent. The baseline had one search, as v2 asked for; an agent that searches several times would do better than that row, at more tokens.
- A small budget costs recall: at 1,000 tokens the dev tasks fall to 54.2% (59.3% with `also`), because the rules alone take about a third of it.
- The stale lines still shown are updates in quite different words, such as "Nodlo charges £5.49 per month" against "Nodlo raised its Plus plan to £6.99".

Time on an 82-file, 2,832-line memory made from the corpus, in Node on a shared 4-core machine, keywords only: about 0.55 s for the first brief on a new snapshot, then about 0.1 s, including for a 10,000-character task. It has not been measured on Cloudflare.

## Limits

- The association list, the filler words and most rule words are English. Other languages work through plain word matching, file names and the embedding model. For text without spaces between words (Japanese, Chinese, Thai) it compares pairs of characters.
- A rule is recognised by its wording. "Likes short summaries" is a preference, so it can be left out when space is short.
