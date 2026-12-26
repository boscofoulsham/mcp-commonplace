# Session saving, undo and the nightly tidy

Two tools and one scheduled job keep the memory current without anyone filing facts by hand.

- `memory_save_session` takes the facts an agent picked out of a conversation and puts each one where it belongs.
- `memory_undo` reverses one save, one tidy or one earlier undo.
- The nightly tidy folds identical lines and lists lines that disagree or look alike.

The server never calls a model. The agent picks the facts, because it has read the conversation; the server checks each against the whole memory. It never closes a line by guessing: it asks, and the agent decides. The code is in `src/core/session/`.

## Saving a session

Input: `{ summary, facts: [{ text, tag, path?, key?, replaces? }], dry_run? }`, 1 to 50 facts. Each fact comes back with an `action` and a `reason`:

| Action | Meaning |
| --- | --- |
| `added` | New, and written. |
| `superseded` | Written, and the line it replaces is closed and stays as history. Only for a line the caller named, or one with the same `key`. |
| `merged` | The same for a line that was named: a fuller text took over, or the same text got a stronger tag or a key. |
| `already_known` | The same text is stored, also when it has a start date still to come (the reason gives it). Nothing written. |
| `dropped` | Not kept: private data, an instruction, noise, or not one plain line. |
| `needs_decision` | Nothing written for this fact. `candidates` has the lines it resembles, `paths` the files it may go in, and `next` the facts to choose from for the next call. |

The other facts of the call are saved, not held back. To settle a `needs_decision`, call again with one of the facts in `next`:

- `replaces` with the id of the line it replaces (`<path>#<id>` if the id is in two files), or that line's exact text;
- `replaces: "none"`: it is a separate fact and both are true. It is saved, and the pair is noted in `evals/tidy/keep.json`, so neither a save nor the tidy asks about it again;
- `path`: the file for a new fact.

Everything a call writes is one commit. The same call again changes nothing: stored text is checked first, and facts of one call never close each other unasked. If something else writes at the same moment, the server reads again and plans again, up to four times; it never overwrites. `dry_run` returns the same plan and writes nothing.

### When a line is closed

Only in these two cases:

1. The caller named it in `replaces`, by id or by its exact text.
2. The new fact has the same `key` as exactly one current line in the same file. The key is the caller's word that both are the same attribute, so never give one key to two things that can both be true, such as two meetings or a launch in two countries.

The server still asks when a keyed pair plainly does not match: the values have different units or periods (pounds and dollars, a month and a year), one line is negated, one is about the past, the new one is a possibility ("might", "will"), the subjects differ, the new tag is weaker, or both facts came in the same call.

An `[inferred]` fact never closes a `[stated]` or `[observed]` line, even with `replaces`.

### What counts as stored already

The same text, apart from case, spacing, the final full stop and curly quotes. Symbols and small words count: "C++" is not "C#", and "has a manager" is not "is a manager". A repeat with a stronger tag or a new key changes the stored line only if `replaces` names it; the reason says so.

Everything else that looks alike, also "£4 per month" and "4 pounds a month", is a question. Shared words cannot tell a new value from another true fact ("a plan at 4 pounds", "a plan at 9 pounds"), so the similarity code in `compare.ts` only finds candidates. Among others it asks about another answer to a named attribute ("Snoozly's database is Postgres", then "MySQL"), the same wording with one part changed, one line negated, and another person in the same job.

### Which file

The file the subject's name belongs to; then `preferences.md` for how the user likes things done and `profile.md` for other facts about the user; then the one file where lines about that subject are, or whose description covers it. If two files fit, or none does, the server asks. "The user" is the person whose memory this is; "user accounts" and "the user interface" are about a product and go to its file. The server has no list of such things: it goes by the words around "user", and if they do not settle it ("The user shops at Tideglow", "The user invites for Snoozly expire") and the line names something that has a file, it asks which file. Without "the", only a few common verbs ("User prefers ...") mean the person.

### Noise

Requests made in the session, steps taken, small talk, questions, moods, test results and things that are over in a day are dropped with a reason. A standing rule is kept however it is worded ("asked me to always ..."), and so is a test or build result that says why or when it happens ("fails on Node 18 because of ...").

## The record of a change

Each save, undo and tidy writes `evals/saves/<yyyy-mm>/<save_id>.json` in the same commit as the change: the time, client, user, summary, what happened to each fact, and every changed line before and after. A `save_id` looks like `sv_2026-12-09_1a2b3c4d`. The record is all an undo needs, so it works from any app and on any later day.

The record holds memory text, so removing something from the memory for good means removing it from the record as well as from the file and the Git history. Facts refused by the privacy filter are never in it, and neither is their text; a summary the filter refuses is replaced by a note.

## Undo

`memory_undo { save_id }` makes a new commit.

- If the files are as the change left them, they are restored byte for byte.
- If they were edited since, only the change's own lines are put back. Later lines stay, and so does the frontmatter.
- If any of those lines was edited, replaced or removed since, nothing is changed and the error (`VERSION_CONFLICT`) lists them in `details.lines`. The same happens if the undo would leave a closed line with no current line in its place, for example because the tidy folded a copy into a line this save wrote. Undo the later change first; if it was a tidy, the error gives its `save_id` (in the hint and in `details.undo_first`).
- An undo has its own `save_id`, so it can be undone.

## The nightly tidy

`[triggers]` in `wrangler.toml` runs it at 03:17 UTC. It uses the comparison above on pairs of lines from the whole memory.

- **Folds** lines with the same text, by the rule above. It keeps the one with the stronger tag, then with a key, then the newer. The other stays in its file, closed and pointing at the kept line. Lines that do not name their subject are folded only under the same heading of one file. At most 20 a night.
- **Lists** current lines that share a key, and lines that look like two answers to one thing or the same thing said twice, the most alike first, at most 20. It never settles these. The next `memory_save_session` returns up to five as `open_decisions`. If both are true, sending one of them with `replaces: "none"` takes the pair off the list. That is a commit with no `save_id`, because no line changed.

To stay fast it does not compare every line with every other. Two lines are compared when they have the same words, apart from numbers and months and up to two neighbouring words on either side ("uses Stripe for payments", "uses Paddle for payments"; "supports Android", "no longer supports Android"), or when they name the same attribute ("Snoozly's CEO is ..."). So it misses some pairs that a save would ask about, such as "Priya Example leads support" and "Priya Example has moved from support to design". It also skips a group of more than 12 such lines, which is a list rather than a mistake, and stops at 1,500 pairs a night, the least alike left out.

Each run that finds something is one commit and one line in `evals/tidy/<yyyy-mm>.jsonl`, and can be undone. Lines brought back by an undo are listed in `evals/tidy/keep.json` too, and are not folded again.

It skips the night when anything was committed in the last 30 minutes, when its own commit is still the newest, when there is nothing to do, or when something is written while it runs. To turn it off, set `TIDY = "off"` under `[vars]`.

Two folded copies with the same text and date in different files have the same line id, so there `superseded_by` equals the line's own id. It means the copy in the other file, never the line itself, and undo checks that such a copy is still there. The tidy log names both files.

## Cost on Cloudflare

Requests to GitHub: a save makes 3 (snapshot, commit, tidy log), and up to 2 more to read `keep.json` when a fact says `replaces: "none"` or a decision is open; an undo makes 3 and a tidy 6. With the vector index on, a save also updates the index for up to three of its files, at up to 11 requests a file; other files are indexed on a later search. That stays under the free plan's 50.

CPU time in Node 22 on a shared 4-core machine, which is not a Worker, for reading the memory and planning, with the fictional benchmark memory (41 files, 474 lines) and larger copies of it with some words changed. Median of 15 runs in a warm process; the middle one of three such measurements:

| Memory | Save, 1 fact | Save, 10 facts | Tidy |
| --- | --- | --- | --- |
| 474 lines | 15 ms | 33 ms | 14 ms |
| 1,284 lines | 19 ms | 51 ms | 87 ms |
| 2,499 lines | 41 ms | 66 ms | 106 ms |

The copies hold far more near-repeats than a real memory, which is the worst case for the tidy; the largest one reaches the limit of 1,500 pairs. Measured on an earlier version: the first call in a new process took 120 to 210 ms, most of it compiling code. Network time is not included.

Cloudflare's free plan allows 10 ms of CPU per request and per scheduled run. These numbers are over that for anything but a small memory, so on the free plan a save or a tidy may be stopped. A stopped run writes nothing, because the only write is the one commit at the end. The paid plan allows 30 seconds per request.

## Limits

- The rules read English. A fact in another language is compared by its words and numbers only, so it finds fewer candidates.
- The server cannot tell a paraphrase from a new fact when few words are shared ("runs support", "is in charge of the help desk"). Both lines then stay. The same goes for lines that only describe their subject ("Priya Example is a designer", then "an engineer") or say what it likes, because both are often true.
- A key is trusted. If an agent gives one key to two different things, the second closes the first; `memory_undo` brings it back.
- `memory_save_session` does not check whether a fact is true.
