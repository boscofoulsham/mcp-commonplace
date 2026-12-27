# Session saving, undo and the nightly tidy

Two tools and one scheduled job keep the memory current without anyone filing facts by hand.

- `memory_save_session` takes the facts an agent picked out of a conversation and puts each one where it belongs.
- `memory_undo` reverses one save, one tidy or one earlier undo.
- The nightly tidy folds identical lines that stand in one place and lists the most similar ones as candidates.

The server never calls a model, and it does not judge what a sentence means: not whom it is about, not whether it contradicts another. The agent does, because it has read the conversation and is a language model. The server does what can be done exactly: it finds identical text, names and keys, ranks stored lines by shared words, writes, and undoes. The code is in `src/core/session/`.

## Saving a session

Input: `{ summary, facts: [{ text, tag, path?, key?, replaces?, stored_line_id? }], dry_run? }`, 1 to 50 facts. Each fact comes back with an `action` and a `reason`:

| Action | Meaning |
| --- | --- |
| `added` | New, and written. `similar` has the current lines close to it, if there are any. |
| `superseded` | The fact is stored, and the line it replaces is closed and stays as history. Only for a line the caller named, or one with the same `key`. |
| `merged` | The same text was stored, and the line, named in `replaces`, got a stronger tag or a key. |
| `already_known` | The same text is stored in that place, also when it has a start date still to come (the reason gives it). Nothing written. |
| `dropped` | Not kept: private data, an instruction, or not one plain line. |
| `needs_decision` | Nothing written for this fact. `paths` has the files it may go in or `candidates` the lines the question is about, and `next` the facts to choose from for the next call. |

The other facts of the call are saved, not held back. Everything a call writes is one commit. The same call again changes nothing: stored text is checked first, and facts of one call never close each other. If something else writes at the same moment, the server reads again and plans again, up to four times; it never overwrites. `dry_run` returns the same plan and writes nothing.

### Similar lines

An added fact comes back with `similar`: `[{ id, path, line, text, text_below?, date }]`, the current lines closest to it, at most 3, and with the sentence "Saved. If the fact changed and one of these is now out of date, call again with replaces set to its id and, if it is in the same file, stored_line_id set to the id of this fact. If both are true, do nothing." (`note` in the structured result). `next` has one call ready to send for each line, except one with the same text as the fact: in another file it is a fact of its own. The other facts of the same call are left out. When no line is close enough, `similar`, `next` and the sentence are not there.

This is a ranking, not a finding. A line scores for each word it shares with the fact, more for a rarer word and less for a number, and long lines score lower. A line in the fact's own file scores 1.25 times as much. The lines may have nothing to do with the fact, and the server does not say that they do.

**There is a floor.** How alike two lines are goes from 0 (no word shared) to 1 (the same words), measured against the size of both. A line in the fact's own file needs 0.20, one in another file 0.30. Without a floor there were always 3 lines, so "The Heron kiosk opens on 3 March 2027." came back with three lines about other things that also "open" or name a month, each with a call that would close it.

The floor was chosen on practice data: 114 updates (30 invented ones, 34 from the dev split of `update-pairs.jsonl`, and from the practice memory 44 superseded lines and 6 with an unmarked newer value) and 30 invented facts about new things, all against the 425 current lines of the practice memory in `bench/corpus`.

| Floor, own file / other file | Updates whose old line is shown | Unrelated lines per new fact |
|---|---|---|
| none (before) | 109 of 114 | 2.97 |
| 0.15 / 0.20 | 109 of 114 | 0.60 |
| **0.20 / 0.30** | 106 of 114 | 0.07 |
| 0.35 / 0.45 | 103 of 114 | 0.03 |

The three that are no longer shown share almost no words with the new fact, such as "The office is at 12 Mill Lane" and "The office moved to 4 Dock Street".

To replace one, send the same fact again with `replaces` set to its id (`<path>#<id>` if the id is in two files) or its exact text. The named line is closed, and the fact is written next to it, in that line's file, whatever `path` says. It gets the old line's key.

If the fact is stored in that file by now, it must not end up there twice:

- Under the same heading as the old line, the stored line is used, and takes the stronger tag if this call sends one.
- Anywhere else in the file it is used only if `stored_line_id` names it. It then moves to the place of the old line, with everything indented below it, and the reason says from which heading. The calls in `next` have the id.
- Without `stored_line_id` a new line is written, and the reason names the other one, which is left as it is.
- A line that already took the place of another stays there, and the new value is written here as well.

If `stored_line_id` is not a current line of that file with exactly this text, the server asks and changes nothing. A line in another file is never used: naming a line there writes the new value in that file too.

The change has the date of the day it is made: the old line ends and the new one starts today. `memory_undo` reverses either.

### Next to `memory_append`

`memory_append` is for one fact now, `memory_save_session` for the end of a session or several things at once. The server's instructions say so to every client, so no client hook is needed.

Both save the new line and then name older lines like it: `possible_updates` there, `similar` here. They look in different ways. `possible_updates` checks one file for lines that seem to hold another value of the same fact, and often names none. `similar` ranks the whole memory by shared words, and names the lines above a floor. So one can show a line that the other does not. The advice is the same: if the fact changed, close the old line; if both are true, do nothing. Either way of closing it (`memory_supersede`, or this tool with `replaces`) works on a line saved by the other. Both take the saved line's id as `stored_line_id`, so that the fact is not stored twice; `supersede_with` and `next` have it filled in.

They differ for a `key` that already has a current value in the file. `memory_append` does not write the line and names the one to supersede. `memory_save_session` replaces it.

Search, saving and the tidy see the same memory files. Documents, stored files and `evals/` are searched or kept elsewhere, and are never compared with a fact. One line is treated differently: under a "History" heading and without an end date, search still returns it, while saving takes it as closed.

### When a line is closed

Only in these two cases:

1. The caller named it in `replaces`, by id or by its exact text.
2. The new fact has the same `key` as exactly one current line in the file it goes in; without a file, as exactly one current line anywhere, if the key has a dot (`snoozly.launch-date`). A key without one, such as `birthday`, means something else in every file and counts only within one, as in search. The key is the caller's word that both are the same attribute. The server trusts it and compares nothing else, so never give one key to two things that can both be true, such as two meetings or a launch in two countries.

An `[inferred]` fact never closes a `[stated]` or `[observed]` line, even with `replaces`.

### When the server asks

- It cannot tell the file (below), or `path` is not a valid one.
- `replaces` names no line, a closed one, more than one, another fact of the same call, or one that a mere `[inferred]` fact may not close.
- The key is on several current lines, on a line in another file (a key with a dot only), on a line with a stronger tag, an end date, no tag or a safety flag, or on another fact of the same call.
- The same text is stored in that file under another heading. It may be the same fact or one about something else.
- `stored_line_id` does not name a current line of the file with this text.
- The same text is stored as history in that file, closed and perhaps replaced: it may come from an old source.
- The file is in the repository but could not be read (it is not UTF-8 text, or GitHub sent something else than the file holds). The other facts of the call are saved.
- The file is full, or the line cannot be closed without losing something in it.

To settle it, call again with one of the facts in `next`, or with `replaces` or `path` as the reason says. `replaces: "none"` means it is a separate fact and all of them are true. It is saved, and the server notes in `evals/tidy/keep.json` that it is separate from the lines shown as similar and from those the last tidy listed with it, so the tidy does not list those pairs again.

### What counts as stored already

The same text, apart from case, spacing, the final full stop and curly quotes. Symbols and small words count: "C++" is not "C#", and "has a manager" is not "is a manager". And it has to stand in the same place: in the same file, under the same nearest heading or unindented label, and under the same parent bullet if it is indented. Two headings with the same words are two places. For a new fact that place is where it would be written, or beside the line that has its key. The same words anywhere else can be about something else, whatever names they contain: "Email is the best way to reach her." in two people's files, or "The launch is on 9 May 2027." under Germany and under France. So a fact that is stored in another file is added. A repeat with a stronger tag or a new key changes the stored line only if `replaces` names it; the reason says so.

### Which file

Pass `path` whenever you know it, and always for facts about the user: `preferences.md` for how they like things done, `profile.md` for the rest.

Without `path` the server picks a file only when the fact names exactly one existing file, by the `name` or an alias in its frontmatter. The folder name of a project is also a name of its files, as in search: "Alpha" is the file `projects/alpha/overview.md` if the project has no other file. If it has more, the server asks which one, unless one of them has that name itself. It also asks when that one word is only the first word of a sentence, which has a capital anyway: "Research suggests ..." need not be about `projects/research/`. It asks when the fact names two files or none, and whenever it says "the user" (or starts with "User"), which can be the person or a product's user. It then offers the files the fact names, the files of the closest lines, and `profile.md` and `preferences.md` if the fact says "the user" or names no file; at most 5.

How a name is found: the longest one wins where two overlap. A one-word name needs a capital, or its spelling in the file, so "the launch" is not the file "Launch". A person's one-word name next to another capitalised word is asked about, because "Priya Marsh" need not be the Priya of `people/priya-example.md`. "Profile", "User", "The user", "Me" and "I" never count as names, nor do the name and aliases of `preferences.md`.

A fact that names one file goes there also when it is mainly about something else: "Dana Wray designs the lamps for Tideglow" goes to Tideglow's file while Dana Wray has none. Pass `path` to choose.

### What is dropped

Private data and instructions, by the same filter as every other write; a text with a line break, control characters or history fields; an empty one; and a bare reply, which is exactly one of: ok, okay, yes, no, done, thanks, thank you, hello, hi. Everything else is saved. Leaving out passing chatter is the agent's job, and the tool description says what to leave out.

## The record of a change

Each save, undo and tidy writes `evals/saves/<yyyy-mm>/<save_id>.json` in the same commit as the change: the time, client, user, summary, what happened to each fact, and every changed line before and after. A `save_id` looks like `sv_2026-12-09_1a2b3c4d`. The record is all an undo needs, so it works from any app and on any later day.

The record holds memory text, so removing something from the memory for good means removing it from the record as well as from the file and the Git history. Facts refused by the privacy filter are never in it, and neither is their text; a summary the filter refuses is replaced by a note.

## Undo

`memory_undo { save_id }` makes a new commit.

- If the files are as the change left them, they are restored byte for byte.
- If they were edited since, only the change's own lines are put back. Later lines stay, and so does the frontmatter.
- If any of those lines was edited, replaced or removed since, nothing is changed and the error (`VERSION_CONFLICT`) lists them in `details.lines`. The same happens if the undo would leave a closed line with no current line in its place, for example because the tidy folded a copy into a line this save wrote. Undo the later change first; if it was a tidy, the error gives its `save_id` (in the hint and in `details.undo_first`).
- An undo has its own `save_id`, so it can be undone.

## Bullets of more than one line

The parser reads the first line of a bullet. Saving works on the whole bullet:

- `text` in `existing`, `similar`, `candidates` and `open_decisions` is the whole bullet: its wrapped lines joined to the first, and sub-items below it, up to 2,000 characters. A fact is one line, but this quote can be sent back as it is, with its line breaks, together with the line's id in `stored_line_id` or `replaces`: it then stands for its first sentence.
- Text without an indent directly below a bullet may be the end of its sentence or a label for what follows. It is given apart, as `text_below`, and the server does not guess.
- A fact counts as stored when it equals the whole sentence, not only its first line. With text that has no indent below it, both readings count.
- `replaces` accepts the whole sentence or, if no other line has that text, the first line.
- A new line goes after everything indented below the line it replaces, and before any text without an indent, so it stays under the same heading or label.
- The tidy never folds a bullet that has more text below its first line.

A line without a tag cannot be closed. The reason says so: add its tag with `memory_str_replace`, then call again. The id stays the same.

If the text result would be over the limit, quoted lines are shortened first, then the options and the facts' own text. Every fact keeps its result, and the text says that it was shortened. The structured result always has everything.

## The nightly tidy

`[triggers]` in `wrangler.toml` runs it at 03:17 UTC, in the memory object. A deployed Worker without the object (none bound, or `USE_MEMORY_ENGINE = "off"`) skips it and logs one line. It works on the whole memory. With hybrid search on, the same schedule then brings the vector index up to date, also when the tidy is off.

- **Folds** lines with the same text, by the rule above. It keeps the one with the stronger tag, then with a key, then the newer. The other stays in its file, closed and pointing at the kept line. The same text under another heading or in another file is only listed. At most 20 a night.
- **Lists** current lines that share a key (one without a dot only within one file), and then the most similar pairs of lines, the most alike first, at most 20 in all and each line in at most 3 pairs. These are only candidates, and the log says so: the tidy cannot tell an update from two true facts, and it settles nothing. The next `memory_save_session` returns up to five as `open_decisions`, also in a new month, until the first tidy that writes to that month's log. If both are true, sending one of them with its `path`, `replaces: "none"` and its id in `stored_line_id` takes the group off the list. That is a commit with no `save_id`, because no line changed.

Pairs are scored by shared words as above, from 0 (none) to 1 (the same words), and listed from 0.45. Not listed: two lines with different keys, lines of two different projects, and pairs recorded as separate. Words that are in more than 150 lines are skipped, to stay fast.

Each run that finds something is one commit and one line in `evals/tidy/<yyyy-mm>.jsonl`, and can be undone. Lines brought back by an undo are listed in `evals/tidy/keep.json` too, and are not folded again.

It skips the night when anything was committed in the last 30 minutes, when its own commit is still the newest, when there is nothing to do, or when something is written while it runs. To turn it off, set `TIDY = "off"` under `[vars]`.

Tidies before 26 December 2026 also folded across files. Two such copies with the same date have the same line id, so there `superseded_by` equals the line's own id. It means the copy in the other file, never the line itself, and undo checks that such a copy is still there.

## Cost on Cloudflare

If GitHub makes the commit and its answer is lost, also when the next try then gets another error such as a rate limit, the save, the undo and the tidy look for their record and report success when it is there. When that cannot be told either, the error says that the change may have been written and names the `save_id` (`details.save_id`), so `memory_undo` can still reverse the change.

Every file of a snapshot is checked against its Git hash, so a text that is not exactly the file's is never edited or taken for the file: it is named as not read. A byte order mark that GitHub leaves out is put back. Hashing 1 MB in 300 files takes about 15 ms of CPU in Node, once per version of a file; later snapshots hash only what has changed.

A new file is only created after GitHub has said, for the exact commit the change is based on, that the path does not exist.

Requests to GitHub: a save makes 3 (snapshot, commit, tidy log), one more when it creates a file, one more while this month has no tidy log yet (last month's is read), and up to 2 more to read `keep.json` when a fact says `replaces: "none"` or a decision is open; an undo makes 3 and a tidy 6. With the vector index on, a save also updates the index for up to three of its files, at about 10 requests a file; other files are indexed on a later search. That stays under the free plan's 50.

A save (a dry run too), an undo and a tidy always read the memory afresh, never the snapshot of up to 30 seconds ago that search and the brief may use. So what another app has just saved or undone counts.

The snapshot has no `evals/` files, so records and logs do not make later calls slower: in a test with 1,825 save records, about five years of one a day, it was the same size as with none. A record of 10 facts is about 4 KB. A record is read only to undo that save, and a tidy log only by a save, an undo and the next tidy.

CPU time in Node 22 on a shared 4-core machine, which is not a Worker, main thread only, with an invented memory of 78 files, 900 KB and about 3,100 fact lines, among them repeats and wrapped sentences. Middle one of three measurements:

| | First in a new process | Later ones |
| --- | --- | --- |
| Save, 1 fact | 183 ms | 17 ms |
| Save, 10 facts | 212 ms | 72 ms |
| Undo | not measured | 7 ms |
| Tidy | 257 ms | 99 ms |

What a file gives by itself (its facts and their words) is kept in memory until the file changes, so a later save reads again only what is new. The first one after the memory object slept, or in a new isolate, reads everything. Network time is not included.

Cloudflare's free plan allows 10 ms of CPU per Worker request and per scheduled run, so this work belongs in the memory object ([architecture.md](architecture.md#where-the-work-runs)). Without it, a deployed Worker skips the tidy and logs one line, and a save in a large memory may be stopped. A stopped run writes nothing, because the only write is the one commit at the end.

## Limits

- The server does not detect contradictions, repeats in other words, or outdated lines. It shows the closest lines and the agent decides. If the agent does not act on them, both lines stay current.
- Closest means shared words, so a line that says the same in other words can be missed. In a test of 30 invented updates (`tests/session-similar.test.ts`), the line that went out of date was among those shown for 28 in a memory of about 90 lines and for 25 in one of about 500. Missed were rewordings such as "Snoozly launches on 3 March 2027" and "Snoozly goes live on 14 April 2027". Real memories will differ.
- Two facts of one call that disagree are both saved, and neither is shown as similar to the other. The tidy may list them.
- The words are stemmed with English rules. Other languages work by exact words.
- Naming a file is not the same as being about it: see "Which file".
- A key is trusted. If an agent gives one key to two different things in one file, the second closes the first; `memory_undo` brings it back.
- `memory_save_session` does not check whether a fact is true or worth keeping.
