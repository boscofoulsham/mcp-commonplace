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

## C. Context brief

`memory_brief { task, max_tokens }` returns what an agent needs to start the task. Optional extra inputs: `also` (other phrasings of the task from the calling agent), `repo`, `project`, `data`.

```text
{ task, brief, tokens, data, data_tokens?, sections: [{ title, items: [{ text, path, line, id, at, tag, why }] }],
  open_runs: Run[], lessons: Item[], check_first: [...],
  to_read: [{ kind, title, description, path, line? }], left_out: [{ path, why }] }
```

- `brief` is the whole answer as readable text, with a source (`path:line`) on every fact, and starts with the data notice. The text block of the result is the same text. An agent that reads only the text block, or only `structuredContent`, gets everything.
- The lists (`sections`, `open_runs`, `lessons`, `check_first`, `to_read`, `left_out`, `notes`) say the same again as data. They are always present and always valid, but **empty unless the caller passes `data: true`**, which is for programs. `data` is a sentence that says which of the two it is. With `data: true`, `data_tokens` is the size of the lists, which `max_tokens` does not cover.
- `task` is the start of the task, 160 characters at most.
- `tokens` is the size of the default `structuredContent` as JSON (characters / 4, rounded up), so it is the larger of the two forms, and never exceeds `max_tokens` (default 2,000; 300 to 12,000). An app that shows its model both forms uses about twice that.
- An item carries `date_passed: "YYYY-MM-DD"` when every date in it was ahead on the day it was recorded and is before today. It is the last of those dates. The text says "date passed 2026-12-18".
- An item carries `contact_not_shown: true` when a phone number or email address in it was replaced by "(phone number not shown)" or "(email address not shown)", because the task is not about reaching anyone.
- `check_first` holds two or more current values recorded under one dotted `key:` in one file.
- An item carries `section`, the headings above it, when there are any ("Hull Textiles > Terms"). The text shows them too.
- The same words in another file or under another heading are another fact, and are shown again.
- An item carries `until` when its end is known, and `planned: [{ text, from, path, line, id }]` when a change is already recorded for a later day. The text shows both.
- `to_read` names saved documents and stored files that match (`kind` is `document` or `file`). Their text is never quoted in the brief.
- An item, or a planned line, may carry `wrapped_text_may_belong_to: "path:line"`: it stands right under the line it replaced, and its wrapped text may be from there.
- An item may carry `may_belong_to_closed_line: "path:line"`: text without an indent directly under a closed line.
- An item may carry `may_be_replaced_by: "path:line"`, a guess (see below).
- Works with no `RUNS_DB` (empty `open_runs`) and with no vector index (lexical only).

**Guesses about age are hints, never verdicts** (added by the lead on 26 December 2026, after three reviews: wording rules keep misreading ordinary lines). The brief does not guess from wording that a plan is over or was carried out. It gives today's date once, and marks a line "date passed" only by arithmetic, when every date in it is certain, was ahead when the line was recorded and is now over; the line keeps its place, and the calling agent judges what that means. A line that looks replaced stays in its normal section, whole, with at most the mark "may be replaced by <path:line>"; nothing states as fact that it is out of date. Standing rules are always current and get no such mark. Only explicit marks (closed, `until:`, superseded, or the same dotted `key:` in one file) may demote a line. A line cut for space is described as not fitting, never as old.

## D. Session saving

`memory_save_session { summary, facts, dry_run }`: the calling agent, in any app, passes the facts it thinks are durable. The server decides what happens to each one, writes everything in one commit and says what it did.

```text
fact in:  { text, tag: stated | inferred | observed, path?, key?, replaces? }
out:      { save_id, commit, results: [{ text, action, path, id, reason, existing? }], undo }
action:   added | merged | superseded | already_known | dropped | needs_decision
```

`memory_undo { save_id }` reverses one automatic change with a new commit, unless a later edit touched the same lines, in which case it says which. The nightly tidy uses the same write path and the same undo.
