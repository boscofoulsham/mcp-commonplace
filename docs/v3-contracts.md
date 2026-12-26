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
                                     supersede_with: { path, line_id, new_line } }]
```

- `compare_with`: both lines are results in their own ranked places and each names the other, newest first, 5 at most. One may replace the other, or both may be true.
- `older_same_key`: the only fold. Two current lines of one file share a topic key, and the older is shown under the newer instead of as a result.
- The same key in two files is ignored, unless it is dotted (`app.launch`). Then it is a `compare_with`.
- `possible_updates`: the new line is saved in any case. The agent closes the old one with `supersede_with` only if the fact changed.

## C. Context brief

`memory_brief { task, max_tokens }` returns what an agent needs to start the task. Optional extra inputs: `also` (other phrasings of the task from the calling agent), `repo`, `project`.

```text
{ task, brief, tokens, sections: [{ title, items: [{ text, path, line, id, at, tag, why }] }],
  open_runs: Run[], lessons: Item[], check_first: [...], left_out: [{ path, why }] }
```

- `brief` is the same content as readable text, with a source (`path:line`) on every fact, and starts with the data notice. An agent that reads only the text gets everything.
- `tokens` is an estimate of `brief` (characters / 4, rounded up) and never exceeds `max_tokens` (default 2,000; 300 to 12,000).
- `check_first` holds facts that look out of date or contradict each other, with both values.
- Works with no `RUNS_DB` (empty `open_runs`) and with no vector index (lexical only).

## D. Session saving

`memory_save_session { summary, facts, dry_run }`: the calling agent, in any app, passes the facts it thinks are durable. The server decides what happens to each one, writes everything in one commit and says what it did.

```text
fact in:  { text, tag: stated | inferred | observed, path?, key?, replaces? }
out:      { save_id, commit, results: [{ text, action, path, id, reason, existing? }], undo }
action:   added | merged | superseded | already_known | dropped | needs_decision
```

`memory_undo { save_id }` reverses one automatic change with a new commit, unless a later edit touched the same lines, in which case it says which. The nightly tidy uses the same write path and the same undo.
