# v3 contracts

What the v3 slices promise each other and other projects. Change a contract here first, then the code. Adding fields is fine; renaming or removing one is not.

## Rules for every v3 feature

- **Any app that speaks MCP gets the whole feature.** Everything is a plain MCP tool with plain text output and `structuredContent`. No feature may need a hook, a plugin, a prompt template, sampling, elicitation or a particular model. A hook may call a tool earlier; it may not be the only way to reach it.
- **The server never needs a paid model call.** Judgement that needs a language model is given to the calling agent through tool inputs and outputs. The server does the deterministic part: matching, checking, merging, storing. Workers AI embeddings and reranking stay optional.
- **v1 and v2 tools keep their names, inputs and output fields.** New inputs are optional.
- **Nothing is deleted for good.** A retired fact stays in its file, closed with `until`. Every automatic change is a Git commit that `memory_undo` can reverse.
- **A missing binding turns one feature off with a clear `NOT_CONFIGURED` error.** It never breaks the other tools.
- Public repo: invented data only (Snoozly Ltd). No em dashes in tracked files. British English.

## A. Live run state

Stored in Cloudflare D1 (binding `RUNS_DB`), never as Git commits. The Worker creates its own tables on first use.

```text
Run:   { id, title, repo, chat_url, agent, parent_id, status, started_at, updated_at, needs, result }
Event: { run_id, at, kind, text, data }

status       queued | running | needs_you | checking | done | failed
needs        null, or { question, options, url }
kind         progress | decision | check | handback | error
check data   { claim, verdict, evidence, checker }   verdict: verified | refuted | unproven | skipped
```

Every field is always present; unknown values are `null`. Times are ISO 8601 UTC. Extra fields are allowed.

| Tool | Input | Returns |
|---|---|---|
| `run_start` | `title`; optional `repo`, `chat_url`, `agent`, `parent_id`, `status` (default `running`), `needs` | `{ run }` |
| `run_update` | `id`; optional `status`, `needs`, `title`, `repo`, `chat_url`, `agent`, `event: { kind, text, data }` | `{ run, event }` (`event` null if none sent) |
| `run_finish` | `id`, `status` (`done` or `failed`), `result`; optional `event` | `{ run, event }` |
| `run_list` | optional `status` (one or a list), `open_only`, `repo`, `parent_id`, `limit`, `id` (one run with its events) | `{ runs }`, or `{ run, events }` with `id` |

- `needs` set means status `needs_you` unless a status is given; moving to any other status clears `needs`.
- `run_finish` is idempotent for the same status and result. A finished run accepts events but not a new status, except through `run_update` with `status: "running"`, which reopens it.
- Every run belongs to the signed-in GitHub user. Text goes through the same privacy filter as memory.

HTTP, same sign-in as `/mcp` (Bearer token from this server's OAuth, allowlist re-checked on every request), read only:

- `GET /api/runs?status=&open_only=&repo=&parent_id=&limit=` returns `{ runs: Run[] }`, newest `updated_at` first.
- `GET /api/runs/:id` returns `{ run: Run, events: Event[] }`, oldest event first; 404 `{ error, message }`.

## B. Similar lines in search and append

Search never hides, folds or moves a line because of its wording. A guess about age is a question to the calling agent, never a verdict.

```text
memory_search   results[].compare_with:   [{ age: newer | older, path, line, text, tag, from?, at?, line_id }]
                results[].older_same_key: [{ path, line, text, tag, from?, at?, id, line_id, version }]
memory_append   possible_updates: [{ index, new_line_id, line_id, path, line, current_text, at?, grade: "check",
                                     supersede_with: { path, line_id, new_line, stored_line_id } }]
```

- `compare_with`: both lines are results in their own ranked places and each names the other, newest first, 5 at most. One may replace the other, or both may be true.
- `older_same_key`: the only fold. Two current lines of one file share a topic key, and the older is shown under the newer instead of as a result.
- The same key in two files is ignored, unless it is dotted (`app.launch`). Then it is a `compare_with`.
- `possible_updates`: the new line is saved in any case. The agent closes the old one with `supersede_with` only if the fact changed. `stored_line_id` in it is the id of the line just saved.
- `memory_supersede` writes the new line in the old line's place, dated today, and never moves or changes a line under another heading, also when one has the same words. If the new text already stands under the old line's heading, the old line is closed against it. Only when the caller names a stored line in `stored_line_id` does that line take the old one's place; the reply says that it was moved and from which heading. The id must be a current line of the same file with exactly the new text and tag, or the call is refused.
- `similar` in `memory_save_session` (section D) is found in another way, so its lines can differ, but the advice is the same: close the old line if the fact changed, and do nothing if both are true. Either tool's way of closing works on a line the other one saved.

## C. Context brief

`memory_brief { task, max_tokens }` returns what an agent needs to start the task. Optional extra inputs: `also` (other phrasings of the task from the calling agent), `repo`, `project`, `data`.

```text
{ task, brief, tokens, lists_included, data_tokens?, sections: [{ title, items: [{ text, path, line, id, at, tag, why }] }],
  open_runs: Run[], lessons: Item[], check_first: [...],
  to_read: [{ kind, title, description, path, line? }], left_out: [{ path, why }] }
```

- `brief` is the whole answer as readable text, with a source (`path:line`) on every fact, and starts with the data notice. The text block of the result is the same text. An agent that reads only the text block, or only `structuredContent`, gets everything.
- The lists (`sections`, `open_runs`, `lessons`, `check_first`, `to_read`, `left_out`, `notes`) say the same again as data. They are always present and always valid, but **empty unless the caller passes `data: true`**, which is for programs. `lists_included` is `false` when they were not sent: `[]` then means "not sent", not "nothing". With `data: true` it is `true`, and `data_tokens` is the size of the lists, which `max_tokens` does not cover.
- `task` is the start of the task, 160 characters at most.
- `tokens` is the size of the default `structuredContent` as JSON (characters / 4, rounded up), so it is the larger of the two forms, and never exceeds `max_tokens` (default 2,000; 300 to 12,000). An app that shows its model both forms uses about twice that.
- The text of a line is never altered.
- When a file in the memory could not be read, `warning` names it, also below the brief in the text. `max_tokens` covers it.
- The newest line of every log among the files that fit the task is shown or, when there is no room, named first in `left_out` (from 500 tokens up). No line of a log stands above a newer one of the same log, except inside `check_first`.
- `check_first` holds two or more current values recorded under one dotted `key:` in one file.
- An item carries `section`, the headings above it, when there are any ("Hull Textiles > Terms"). The text shows them too.
- The same words in another file or under another heading are another fact, and are shown again.
- An item carries `until` when its end is known, and `planned: [{ text, from, path, line, id }]` when a change is already recorded for a later day. The text shows both.
- `to_read` names saved documents and stored files that match (`kind` is `document` or `file`). Their text is never quoted in the brief.
- An item, or a planned line, may carry `wrapped_text_may_belong_to: "path:line"`: it stands right under the line it replaced, and its wrapped text may be from there.
- An item may carry `may_belong_to_closed_line: "path:line"`: text without an indent directly under a closed line.
- An item may carry `may_be_replaced_by: "path:line"`, a guess (see below).
- Works with no `RUNS_DB` (empty `open_runs`) and with no vector index (lexical only).

**Guesses about age are hints, never verdicts** (added by the lead on 26 December 2026, after three reviews: wording rules keep misreading ordinary lines). The brief does not guess from a date in a line that a plan is over. It gives today's date and weekday once, says that lines may name days already past, and shows when each line was recorded; the calling agent compares. A line that looks replaced stays in its normal section, whole, with at most the mark "may be replaced by <path:line>"; nothing states as fact that it is out of date. Standing rules are always current and get no such mark. Only explicit marks (closed, `until:`, superseded, or the same dotted `key:` in one file) may demote a line. A line cut for space is described as not fitting, never as old.

## D. Session saving

`memory_save_session { summary, facts, dry_run }`: the calling agent, in any app, passes the facts it thinks are durable. The server decides what happens to each one, writes everything in one commit and says what it did.

```text
fact in:  { text, tag: stated | inferred | observed, path?, key?, replaces?, stored_line_id? }
out:      { save_id, commit, results: [{ text, action, path, id, reason, existing?, similar?, candidates?, paths?, next? }], note?, undo, open_decisions? }
similar:  [{ id, path, line, text, text_below?, date }], at most 3
action:   added | merged | superseded | already_known | dropped | needs_decision
```

**What the server may decide by itself** (narrowed by the lead on 26 December 2026, after a fourth review: rules made of word lists were asked to be complete, and never were. Do not add one. The calling agent is a language model and makes these judgements.)

- **The same fact.** Identical text (after trivial normalisation: case, spacing, final full stop, curly quotes) is the same fact only in the same file, under the same nearest heading or unindented label, and under the same parent bullet if it is indented. Never across files, headings or labels, whatever names the sentence contains. This holds for `already_known`, for tidy folds and for `replaces`. (Decided by the lead on 26 December 2026, in place of a rule that looked for names in the sentence: "Email is the best way to reach her." is true of two people.)
- **Closing a line.** Only when the caller names it in `replaces` (line id or exact text), or when the new fact carries the same `key` as exactly one current line in the same file, or, for a dotted key (`app.launch`), anywhere if no file is known. A plain key (`birthday`) means nothing in another file, as in section B. `[inferred]` never closes `[stated]` or `[observed]`. The server trusts the key: it does not compare subjects, units or negation.
- **Which file.** The one in `path`; or, without `path`, the only existing file the fact names by its name or an alias. A project's folder name is a name of all its files, unless one of them has that name itself, or its one word is only the first word of a sentence ("Research suggests ..."). Otherwise, and whenever a fact without `path` says "the user", it is `needs_decision` with file options. The server never guesses whom a sentence is about. The tool description tells the agent to pass `path` for facts about the user (`profile.md`, `preferences.md`).
- **Similar lines.** The server never says that two lines contradict each other. An added fact comes back with the closest current lines above a floor, at most 3 and often none, ranked by shared words (rarer words count more, and lines in the same file come first when equally close), and the sentence "Saved. If the fact changed and one of these is now out of date, call again with replaces set to its id and, if it is in the same file, stored_line_id set to the id of this fact. If both are true, do nothing." `next` has that call ready for each similar line.
- **`replaces` after the fact.** It closes the named line and stores the fact in one call, in the place of the old line. If the text is stored under the same heading already, that line is used. A line under another heading is used, and moved, only when the caller names it in `stored_line_id`. Otherwise the new line is written, and other lines with the same words are left alone. Undo covers it.
- **`already_known`** only when the same fact, as defined above, stands where this one would go: in its file, under the heading a new line would get (or beside the line with its key). `merged` needs `replaces` too.
- **`needs_decision`** only for what the code can state exactly: no file, a `replaces` or `key` that cannot be followed, or a text that is stored in the same file under another heading, or as history. The other facts of the call are saved, not held back.
- **`dropped`** only for private data or an instruction (the existing filter), a text that is not one plain line, an empty one, or a bare reply from a fixed list of nine.
- `replaces: "none"` always saves the fact, and records that it is separate from the lines shown as similar and from those the last tidy listed with it.
- The nightly tidy folds only identical lines in one place, as defined above. It lists the most similar pairs as candidates, says that they are only that, and leaves out pairs recorded as separate.
- An identical second call changes nothing. Facts of one call never close each other.
- Property to test: no line is ever closed unless it was named by id, by text or by key. No operation changes or moves a line it was not given, a heading that had a current line and was given a new value still has one, and every change has the date of the day it is made.

`memory_undo { save_id }` reverses one automatic change with a new commit, unless a later edit touched the same lines, in which case it says which. The nightly tidy uses the same write path and the same undo.
