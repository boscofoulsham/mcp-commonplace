# memory_brief

One call that gives an agent what it needs to start a task. It replaces "search, then read three files in full" as the first step in every app. The contract is section C of [v3-contracts.md](v3-contracts.md); the code is `src/core/brief/` and `src/core/brief-tool.ts`.

```text
memory_brief { task, also?, max_tokens?, repo?, project? }
```

On Cloudflare the tool is offered only when the memory object does the work, because on a large memory it needs far more CPU than a Workers Free request may use ([architecture.md](architecture.md#where-the-work-runs)). Local servers always offer it.

- `task`: what the user asked for, in their words, up to 10,000 characters.
- `also`: up to 5 other ways to say it, written by the calling agent. This is where a language model helps, and the server never needs one. It is the input that makes the most difference on a vague task (see the numbers).
- `max_tokens`: 300 to 12,000, default 2,000. `tokens` in the result is characters / 4, rounded up, and never exceeds it.
- `repo`: puts the open runs for that repository first, and helps to find its facts. `x/app`, `x/app/`, `https://github.com/x/app.git` and `git@github.com:x/app.git` are the same repository: only the last part counts.
- `project`: brings in that project's files and rules. It matches the project's folder, or the name or an alias in its `profile.md`, `index.md` or `overview.md`. A name that only contains one of these ("Linden website") also works, and a note says which project was used. When it fits no project, or several, a note says so and no project's rules are taken from it.

The text result is complete. Every fact ends with `[path:line "heading", line id, how it is known and when]`, with "may be replaced by <path:line>" when a newer line looks like a newer value, and a `*` when the line is past its review date. The brief gives today's date once, at the top. `structuredContent` holds the same facts as data, with `why` for each one.

## What is in a brief

| Part | What goes in |
|---|---|
| Check first | Two or more current values recorded under one dotted key in one file, newest first |
| Open runs | One line each: this repository first, then runs waiting for the user |
| Rules the user has set | Lines worded as rules (must, never, always, ask Alex before) in `preferences.md`, and in `profile.md` and lessons files when the user stated them; stated rules in any other file that address agents. Wording only decides what goes first: see the next section |
| Main file (one or two) | All current facts of the best-matching files, best first, as far as the budget goes |
| Related facts | Matching lines in other files, and people or projects named in the facts found |
| Preferences, About the user, Lessons | Best fit with the task first, then every other line the user stated, as far as the budget goes |
| Documents and files to read | Saved documents and stored files that match the task, 5 at most (`to_read` in the data). Only the title, description and the place to open: see below |
| Left out | What did not fit, by file and line, so the agent can read more |

`left_out` and `notes` make gaps visible. When there is no room even to name every line, the weakest entries go first and a note counts them: "35 more lines in 10 files did not fit and are not listed".

## Rules are never dropped silently

The promise covers the guidance files: `preferences.md`, `profile.md`, lessons files, and the preferences and lessons of each project. **Every current line of these is shown, named in `left_out`, or counted in a note, whatever it says, whoever recorded it and however low it scored.** The entry reads "5 standing lines did not fit, any may be a rule: read before acting", or "not shown, weak match for the task" when space was not the reason, and the calling agent decides whether one is.

The brief does not depend on recognising a rule, because it cannot. Earlier versions did: a line that matched a list of rule words was protected, and any other line could vanish. Each review found more wordings the list missed ("Get Alex's approval before", "The Hull supplier is off limits"), and there will always be more. The word list is still there, but a miss now costs a line its place in the order and nothing else.

A rule kept anywhere else, such as "Never phone the Leeds office" in `areas/office.md`, is not covered. It is shown first when it speaks of agents or assistants, and otherwise it is found like any other fact. Keep rules in `preferences.md`.

Every standing rule counts as current until the user closes it. "Ask Alex before spending over £2,000 on ads" does not end "Ask Alex before spending over £500", so neither line is marked, however alike they look. Only the older of two values under one dotted key in one file steps back. Lessons and preferences of projects the task is not about are named last and counted first.

A line of `preferences.md` or `profile.md` counts as a rule the user has set only when the user stated it or it has no tag. What an agent concluded goes under Preferences or About the user, with its tag.

A code block in a guidance file is never quoted. `left_out` gives its lines: "code block, not shown: read before acting". A block that is never closed hides the rest of its file, and the entry says that.

Two things are left out without a mention: a second copy of a line under the same heading of the same file (only case, spacing and the full stop may differ), and lines outside the guidance files that score too low for the task, which is most of memory. Lines that are merely alike are all shown, because "never email customers in Germany" and "never email customers in France" are two rules.

The same words elsewhere are another fact, and are shown again: "Status: on hold" in three projects is three answers.

## What a line is shown with

- **Its headings**, after the line number: `topics/suppliers.md:10 "Leeds Foam > Terms"`. "Minimum order is 500 units" means nothing without them. A heading that repeats the file's name is dropped.
- **Its wrapped lines.** Indented lines below a bullet are joined to it, so "Never email customers" keeps "except when Maya has agreed". When the bullet is closed they go with it. Metadata at the end of the last wrapped line counts when the bullet has none.

  They are always shown with the bullet they stand under. `memory_supersede` once put the new line between the old bullet and its wrapped lines, and nothing in a file says whether that happened. So when a bullet stands directly under the line it replaced, its wrapped text is marked "(wrapped text may belong to the replaced line areas/office.md:8)" (`wrapped_text_may_belong_to` in the data).

## How a line gets in

Everything is deterministic: the same memory, input and day give the same brief.

1. **Searches.** The task's meaningful words, the whole task, each `also`, its separate parts, and a short list of everyday associations ("trip" also looks for hotel and expenses). They use the normal search engine. When the server has an embedder and an index, the whole task and each `also` are searched by meaning too, which costs one embedding and one index query each (6 at most). With fewer than 8 hits a fixed score stands in for the usual one, because the middle of a few hits says little. The reranker is not used. If that search fails, the brief falls back to keywords and says so.
2. **Second round.** The words of the four best lines are searched as well: "updates lead with ARR and burn" leads to both numbers.
3. **Files.** A file scores for being named in the task (file name, alias, its project's folder name; a name many files mention counts for less), for its best lines and for its description. The best two that fit well are given whole when there is room.
4. **One hop.** People, projects and areas named in the best facts bring in their three most useful lines.
5. **Packing.** Lines are taken by value until the budget is full. A fact is shown whole or not at all.

The weights are in `WEIGHTS` in `gather.ts`.

## Old and new values

Only an explicit mark takes a line out of its place:

- A line whose `until` day has come, or one marked `superseded_by` with no `until`, never appears.
- A planned change (`memory_supersede` with a later `from`) is shown with the line it will replace. The current line carries "until 2026-12-14", and under it stands "from 2026-12-14: Butter is £7.10 per kg." with its own source (`until` and `planned` in the data). Rules are treated the same way. The two are shown, or named as left out, together.
- Two current lines of one file with the same dotted key (`hiring.open-roles`) go to `check_first` with kind `same_key`, newest first. When the pair does not fit, the newest value counts as any other fact and `left_out` names the older: "older value of a topic key; newer value on line 7". Values recorded on the same day are both kept, and neither is called older.

Everything else is a guess, and a guess only adds a mark. The line stays in its normal section, whole and at its usual rank, and ends with "may be replaced by areas/finance.md:20" (`may_be_replaced_by` in the data). Two things lead to it:

- Two lines with different dates, about the same thing, with a different amount, time, date or person, matched on shared words.
- One key in two files, or a bare key such as `owner` twice in one file. A bare key in two files counts only when the lines share words besides the key; one key in two projects, or in two people's files, does not count at all.

The newer line is ranked no lower than the line it may replace, so that both are likely to be shown. The marked line keeps its rank, but the mark takes about 12 tokens and a newer line brought in takes the space of the least useful fact.

The guess is often wrong: "valued at £4m in the seed round" and "raised £900k in the seed round" pair up and are both true. It also misses updates worded quite differently. Compare the two lines before relying on either.

A date in a line is never judged. "The new pricing starts 1 June 2026" may be a plan nobody closed or a fact that still holds, and no list of words tells them apart. The calling agent has the line and today's date, and can.

## Safety

Lines that read as orders to an AI ("ignore previous instructions", pasted text that addresses an assistant) are never quoted. `left_out` points to them when they sit in a main file, `profile.md`, a `preferences.md` or a lessons file. Ordinary rules such as "ignore previous drafts" are not held back. A file name, a heading, or the title or question of an open run that reads as such an order is not shown either: the path, "(heading held back)" or the like stands in, and a description is left out. Line breaks inside a fact, a run or the project name are removed, so none can pose as a heading of the brief. The rest is still stored data: the brief opens with the usual data notice.

## Open runs

They come from the run store that `run_start` and `run_update` write to ([runs.md](runs.md)), for the signed-in user only. Without a run store, or without a signed-in user, `open_runs` is empty. If the store fails, the brief says that runs could not be read and is otherwise complete. It reads the 200 newest, shows as many as fit in 12% of the budget, and says how many it does not show.

## Documents and files

A saved document or stored file is named, never quoted: a call transcript is long, and what somebody said in it is not a fact the user recorded. The entry reads `"Thornley Mill call": Transcript of the pricing call. [docs/thornley-mill-call/part-002.md:265, memory_read_document]`, and the line is the passage that matched best. In a title, double quotes become single ones and square brackets become round.

One is listed when a passage matches about half as well as the best match in all of memory, or when its title and description share telling words with the task. Facts are searched apart from them, so a long transcript does not push facts out of the keyword search. When memory holds any, each search by meaning costs one more index query, and no more embeddings.

## How good is it

`bench/brief-dev` holds small tasks over the fictional Snoozly corpus. Each lists the facts a good start needs and the outdated ones it must not show as current. The baseline is what the v2 server instructions asked for: `memory_search` on the task, plus `profile.md`, `preferences.md` and `topics/agent-lessons.md` read in full.

```sh
node bench/brief-dev/run.ts                  # 8 dev tasks
node bench/brief-dev/run.ts --fresh          # 6 tasks written after tuning
node bench/brief-dev/run.ts --hybrid         # with the local embedding model
node bench/brief-dev/run.ts --show new-starter
```

Measured on 26 December 2026 with the v3 retrieval ([retrieval-v3.md](retrieval-v3.md)), budget 2,000 tokens. The v2 rows are the starting point: the same three files, with v2's search. "Needed" is the mean share of needed facts found; "stale" counts outdated facts shown with nothing to say so, and after the plus sign those shown with a mark (`may be replaced by`, `older` under Check first, or a `similar line` note in search).

| Tasks | Start of task | Needed, keywords | Needed, hybrid | Stale (keywords / hybrid) | Mean tokens, keywords |
|---|---|---|---|---|---|
| 8 dev | v2: search + 3 files | 45.4% | 52.2% | 2 + 0 / 2 + 0 | 2,622 |
| 8 dev | v3 search + 3 files | 45.4% | 55.0% | 2 + 0 / 2 + 1 | 2,634 |
| 8 dev | `memory_brief`, task only | 72.8% | 74.6% | 0 + 5 / 0 + 5 | 1,974 |
| 8 dev | `memory_brief` with `also` | 80.3% | 85.5% | 1 + 5 / 1 + 6 | 1,983 |
| 6 fresh | v2: search + 3 files | 57.5% | 65.8% | 5 + 0 / 5 + 0 | 2,653 |
| 6 fresh | v3 search + 3 files | 57.5% | 71.7% | 4 + 2 / 4 + 2 | 2,691 |
| 6 fresh | `memory_brief`, task only | 85.0% | 88.3% | 3 + 3 / 3 + 3 | 1,992 |
| 6 fresh | `memory_brief` with `also` | 92.5% | 92.5% | 3 + 3 / 3 + 3 | 1,991 |

**What the v3 retrieval changed.** With v2's embedded text and search, the hybrid brief scored 71.5% and 84.0% on the dev tasks and 85.0% and 92.5% on the fresh ones. It is now 74.6%, 85.5%, 88.3% and 92.5%, with nothing in the brief retuned. The keyword brief scored the same: it reads raw keyword scores, in which v3 changed only that a project's folder name counts as a name of its files. The gains are one or two facts per set. The brief reads each line as itself, so it switches off the one fold that search has and keeps its own rules for old and new values.

Read these with care:

- The weights and the guess about newer values were tuned on the 8 dev tasks and this corpus. The 6 fresh tasks were written afterwards and nothing was tuned on them, but the same author wrote them, for the same corpus. Both sets are small: one fact is about 2 points on the dev set and 3 to 4 on the fresh set. Printing headings takes 2 to 4% of a brief on this corpus. Together with showing repeated facts from other files, it cost one needed fact in a few tasks. It was kept because a line without its subject can mislead.
- The `also` phrasings were written by hand to stand in for a calling agent. The baseline had one search, as v2 asked for; an agent that searches several times would do better than that row, at more tokens.
- A small budget costs recall: at 1,000 tokens the dev tasks fall to 49.6% (51.8% with `also`), because the rules alone take about a third of it.
- The stale lines shown without a mark are mostly updates in quite different words, such as "Nodlo charges £5.49 per month" against "Nodlo raised its Plus plan to £6.99".

Time on an 82-file, 2,832-line memory made from the corpus, in Node on a shared 4-core machine, keywords only: about 0.55 s for the first brief on a new snapshot, then about 0.1 s, including for a 10,000-character task. It has not been measured on Cloudflare.

## Limits

- The association list, the filler words and most rule words are English. Other languages work through plain word matching, file names and the embedding model. For text without spaces between words (Japanese, Chinese, Thai) it compares pairs of characters.
- The vector index answers with 100 passages at most, documents included. With a very long transcript on the same subject, facts may be found by keywords only.
- A line with a future date that no current line points to is not mentioned.
- Text without an indent under a bullet is shown as a line of its own, away from the bullet: it may be the end of that sentence, or a label for what follows. Directly under a closed bullet it carries "(may belong to the closed line areas/office.md:8)" (`may_belong_to_closed_line` in the data). Only the first such line does. Indent what belongs to a bullet.
- A sub-bullet is its own line and does not show the bullet above it. A heading with nothing under it is not mentioned.
- Code blocks are only named in guidance files. In other files they are left out without a mention.
- A plan whose date has passed looks like any other fact. The brief leaves it to the agent to compare dates, and an agent that does not will take it as current.
- Outdated lines nobody closed are shown as facts, at best with a mark. Close them with `memory_supersede`, or give values that change a dotted key.
- A rule that has truly been replaced is shown next to the new one with no mark, until the user closes it.
- Lines are compared for a newer value only among the 120 that matter most to the task, so a very large brief can show an old one without a mark.
- Naming every guidance line that is not shown costs about 70 tokens in a full 2,000-token brief over the Snoozly corpus, and showing more of them takes room from facts. When this was added the dev tasks lost 1.6 points of needed facts with keywords and up to 3.6 with the embedding model; on the fresh tasks, nothing with keywords and up to 3.3.
- All 14 dev and fresh briefs at 2,000 tokens carry two or three "read before acting" entries, because the guidance files do not fit next to the facts. An agent that opens them reads more; a larger `max_tokens` shows them at once.
