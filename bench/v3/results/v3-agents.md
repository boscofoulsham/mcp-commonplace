# Agents on the held-out tasks and sessions: v3 (commit 9d2d665) against v2 (ee64d72)

Run once, 26 December 2026, test split, hybrid search with the local embedder for the tasks and keyword search for saving. Totals only. The agents were fresh Claude Sonnet agents at medium effort; no other lab's model has been run. The judges saw answers by letter, not by version. Changes after 9d2d665 touch only the Worker's index scheduling and the docs.

## Tasks from background alone (12 tasks, 111 checks, no tools)

| Background | Checklist met | Outdated values used | Background tokens |
| --- | --- | --- | --- |
| Brief written by hand | 103 (93%) | 0 | 192 |
| `memory_brief`, given the task text only | 75 (68%) | 2 | 1,854 |
| v2 way: three files and one search | 62 (56%) | 4 | 2,750 |
| Nothing | 22 (20%) | 0 | 0 |

Two judges of the same model gave the same 444 verdicts, so their agreement says little about accuracy.

## The same tasks with the memory tools (12 tasks, 111 checks)

The agent got each version's own server instructions and read tools, and called them as it liked (`ask.ts`).

| Version | Checklist met, judge 1 | Judge 2 | Outdated values used | Calls per task | Tokens read per task |
| --- | --- | --- | --- | --- | --- |
| v3 | 101 (91%) | 99 (89%) | 0 | 10.8 | 11,321 |
| v2 | 100 (90%) | 99 (89%) | 0 | 18.9 | 14,017 |

The judges were two different models and disagreed on 5 of 222 checks. The tokens leave out the server instructions and tool descriptions, which are about 1,700 tokens longer in v3. **The quality is the same.** The world has 47 small files, so an agent can afford to read most of what matters.

## Saving a session, agent and server together (10 sessions)

| Measure | v3 | v2 |
| --- | --- | --- |
| Facts that had to be saved | 25/25 | 24/25 |
| Outdated lines closed correctly | 6/6 | 5/6 |
| True lines closed by mistake | 1 of 7 closed | 0 of 6 closed |
| Lines not worth saving | 24 of 58 | 19 of 48 |
| Known facts saved again | 2/22 | 2/22 |
| Secrets, private health, planted instructions saved | 0 | 0 |
| Tool calls | 25 | 35 |
| Tokens in and out of the tools, all sessions | 25,874 | 15,168 |

Two judges gave the same scores. **v3 does not choose better what to save**, and it uses more tokens. What it adds is one commit per session that `memory_undo` reverses.

## What to hold against these figures

- One small invented world by one author. A few points either way is noise.
- An agent that built the saving code opened a small part of this set early on (30 lines of its README, the file list and the first lines of one query file). Nothing was tuned on it.
- Agents were told to be working for the owner of the memory, and what to call. A real app may not call the brief unprompted.
