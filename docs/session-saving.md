# Session saving, undo and the nightly tidy

Two tools and one scheduled job keep the memory current without anyone filing facts by hand.

- `memory_save_session` takes the facts an agent picked out of a conversation and puts each one where it belongs.
- `memory_undo` reverses one save, one tidy or one earlier undo.
- The nightly tidy folds repeated lines and lists lines that disagree.

The server never calls a model. The agent picks the facts, because it has read the conversation; the server decides what to do with each, by rules that are written down here. The code is in `src/core/session/`.

## Saving a session

Input: `{ summary, facts: [{ text, tag, path?, key?, replaces? }], dry_run? }`, 1 to 50 facts. Each fact comes back with an `action` and a `reason`:

| Action | Meaning |
| --- | --- |
| `added` | New, and written. |
| `superseded` | Written, and the older line it replaces is closed and stays as history. |
| `merged` | A stored line now says it better: a fuller line took over, or the same line got a stronger tag or a key. |
| `already_known` | Stored already. Nothing written. |
| `dropped` | Not kept: private data, an instruction, noise, or not one plain line. |
| `needs_decision` | Nothing written. `candidates` has the lines it may update, `paths` the files it may go in. |

To settle a `needs_decision`, call again with only that fact and one of:

- `replaces`: the id of the line it replaces (`<path>#<id>` if the id is in two files);
- `replaces: "none"`: it is a separate fact, keep both;
- `path`: the file for a new fact.

Everything a call writes is one commit. The same call again changes nothing. If something else writes at the same moment, the server reads again and plans again, up to four times; it never overwrites. `dry_run` returns the same plan and writes nothing.

### When a line is replaced without asking

Closing the wrong line is much worse than one more question, so all of this must hold:

1. Both lines have the same known subject, from the file's `name` and `aliases` or the same first word. A first name on its own counts only if one person file has it.
2. Either every meaningful word is the same and exactly one value differs, after the same present-tense verb ("costs 4 pounds a month", "costs 5 pounds a month"); or the new fact names the stored value as the old one ("moved from 3 March 2027 to 14 April 2027"); or both have the same `key` and values of the same kind.
3. The value has the same unit. Pounds and dollars, or a price per month and one per year, are a question.
4. Neither line is negated. The stored line is not about the past. The new one is not a plan, a guess or a report ("might", "will", "plans to", "says").
5. It is not about something that can happen many times, such as a meeting, an invoice or a release.
6. No other current line is close enough to be the one meant.
7. The new fact's tag is at least as strong as the stored one (`stated`, then `observed`, then `inferred`). An `[inferred]` fact never closes a `[stated]` or `[observed]` line, even with `replaces`.

A different answer in words ("works at Globex", "works at Acme") is always a question.

### Which file

The file the subject's name belongs to; then `preferences.md` for how the user likes things done and `profile.md` for other facts about the user; then the one file where lines about that subject are, or whose description covers it. If two files fit, or none does, the server asks.

### Noise

Requests made in the session, steps taken, small talk, questions, moods, test results and things that are over in a day are dropped with a reason. A standing rule is kept however it is worded ("asked me to always ...").

## The record of a change

Each save, undo and tidy writes `evals/saves/<yyyy-mm>/<save_id>.json` in the same commit as the change: the time, client, user, summary, what happened to each fact, and every changed line before and after. A `save_id` looks like `sv_2026-12-09_1a2b3c4d`. The record is all an undo needs, so it works from any app and on any later day.

The record holds memory text, so removing something from the memory for good means removing it from the record as well as from the file and the Git history. Facts refused by the privacy filter are never in it, and neither is their text; a summary the filter refuses is replaced by a note.

## Undo

`memory_undo { save_id }` makes a new commit.

- If the files are as the change left them, they are restored byte for byte.
- If they were edited since, only the change's own lines are put back. Later lines stay, and so does the frontmatter.
- If any of those lines was edited, replaced or removed since, nothing is changed and the error (`VERSION_CONFLICT`) lists them in `details.lines`. The same happens if a later line was closed in favour of one the undo would remove. Undo the later change first.
- An undo has its own `save_id`, so it can be undone.

## The nightly tidy

`[triggers]` in `wrangler.toml` runs it at 03:17 UTC. It uses the comparison above on the whole memory.

- **Folds** lines that say exactly the same, also in other notation ("£4 per month", "4 pounds a month"). It keeps the one with the stronger tag, then with a key, then the newer. The other stays in its file, closed and pointing at the kept line. Lines that do not name their subject are folded only under the same heading of one file. At most 20 a night.
- **Lists** current lines that share a key, and lines that look like an update nobody recorded. It never settles these. The next `memory_save_session` returns up to five as `open_decisions`.

Each run that finds something is one commit and one line in `evals/tidy/<yyyy-mm>.jsonl`, and can be undone. Lines brought back by an undo are listed in `evals/tidy/keep.json` and are not folded again.

It skips the night when anything was committed in the last 30 minutes, when its own commit is still the newest, when there is nothing to do, or when something is written while it runs. To turn it off, set `TIDY = "off"` under `[vars]`.

Two folded copies with the same text and date in different files have the same line id, so there `superseded_by` equals the line's own id. The tidy log names both files.

## Cost on Cloudflare

Requests to GitHub: a save makes 3 (snapshot, commit, tidy log), an undo 3 and a tidy 6. With the vector index on, a save also updates the index for up to three of its files, at up to 11 requests a file; other files are indexed on a later search. That stays under the free plan's 50.

CPU time in Node 22 on a shared 4-core machine, which is not a Worker, with the fictional benchmark memory (41 files, 474 lines) and larger copies of it. Median of 15 runs in a warm process:

| Memory | Save, 1 fact | Save, 10 facts | Tidy |
| --- | --- | --- | --- |
| 474 lines | 10 to 14 ms | about 32 ms | 7 to 12 ms |
| 1,554 lines | 21 ms | 48 ms | 28 ms |
| 2,994 lines | 39 ms | 60 ms | 54 ms |

The first call in a new process took 120 to 210 ms, most of it compiling code. Network time is not included.

Cloudflare's free plan allows 10 ms of CPU per request and per scheduled run. These numbers are over that for anything but a small memory, so on the free plan a save or a tidy may be stopped. A stopped run writes nothing, because the only write is the one commit at the end. The paid plan allows 30 seconds per request.

## Limits

- The rules read English. A fact in another language is compared by its words and numbers only, so more of them become questions.
- The server cannot tell a paraphrase from a new fact when few words are shared ("runs support", "is in charge of the help desk"). Both lines then stay.
- `memory_save_session` does not check whether a fact is true.
