# mcp-commonplace

One shared memory for every AI agent you use: an MCP server on Cloudflare Workers, signed in with GitHub, storing plain markdown in a private GitHub repo you own.

[![CI](https://github.com/boscofoulsham/mcp-commonplace/actions/workflows/ci.yml/badge.svg)](https://github.com/boscofoulsham/mcp-commonplace/actions/workflows/ci.yml)
[![benchmark](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/boscofoulsham/mcp-commonplace/badges/score.json)](bench/results/latest.md)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

Claude on a personal account, Claude on a work account, Claude Code and Grok each forget what the others learned. This gives them one memory, as files you can read, diff and revert. It is for people who run several agents and want them to share what they know without handing it to a vendor. (A commonplace book is the old habit of keeping one notebook of everything worth remembering.)

**What v2 adds:** search that finds facts phrased differently from the question, facts that know when they stopped being true, a tidy-up pass that proposes fixes as a pull request, and a benchmark that measures each step against v1. Built by Bosco Foulsham, December 2026.

**Documents and files:** agents can also save long text (a Google Doc export, PDF text, a call transcript) and actual files (PDFs, images, .docx) where every other agent, on any account, can read them back. No more prep docs stranded behind a link only one account can open. See [Documents and files](#documents-and-files).

## Measured against v1 and v2

On a fictional company's memory (Snoozly Ltd: 41 files, 515 searchable entries, 474 fact lines plus one per file, written blind to the search code), 117 queries an agent would really send, split by a hash of their id into 36 dev and 81 held-out test queries; everything was tuned on dev only. Full tables, per query type, are in [bench/results/latest.md](bench/results/latest.md); `npm run bench` reproduces them. The benchmark badge is the share of 35 checks met: 27 regression floors (a miss fails CI) and 8 targets set a step above today's numbers (a miss is reported, never hidden), so it reads below 100% until the weak spots below are fixed. No target is met yet; several measure the v2 pipeline, which is kept as the "before".

| Search (test split, 81 queries) | recall@5 | MRR | nDCG@10 |
|---|---|---|---|
| v1: weighted token overlap | 0.469 | 0.408 | 0.413 |
| v2 lexical: BM25F (no model; what a Worker without the optional bindings serves) | 0.660 | 0.603 | 0.615 |
| v2 dense: bge-small-en-v1.5 | 0.728 | 0.575 | 0.621 |
| v2 hybrid: BM25F + dense, reciprocal rank fusion (the default once the optional bindings are added) | 0.667 | 0.626 | 0.649 |
| v2 hybrid + rerank: bge-reranker-base over the top 20 (opt-in) | 0.802 | 0.692 | 0.726 |
| v3 lexical, with other phrasings from the calling agent (`also`) | 0.846 | 0.748 | 0.786 |
| v3 hybrid: score fusion, file description embedded with every line (the default now) | **0.846** | **0.751** | **0.785** |
| v3 hybrid, with other phrasings from the calling agent (`also`) | **0.932** | **0.855** | **0.880** |

| Facts that changed (test split) | Current value ranked first | Old value in the top 5 |
|---|---|---|
| v1, updates recorded with `memory_supersede` (25 queries) | 0.600 | 0.720 |
| v2 hybrid, same queries | 0.800 | **0.000** |
| v3 hybrid, same queries | **0.920** | **0.000** |
| v1, updates written as a plain new line (17 queries) | 0.588 | 0.882 |
| v2 hybrid, same queries | 0.529 | 0.882 |
| v3 hybrid, same queries | 0.412 | 0.882 |

What the numbers say, including where the new version does not win. The test split had been looked at before v3 was built, so its v3 rows are not held out, and the `also` phrasings were written by someone who knew the memory: see [docs/retrieval-v3.md](docs/retrieval-v3.md).

- **v3 finds most paraphrases.** Recall@5 on the 37 paraphrased test queries went from 0.405 (v2 hybrid) to 0.824. The gain comes from embedding each file's description with its lines and from fusing scores instead of ranks. It is worse than v2 on alias queries (0.875 against 1.000, 8 queries).
- **v2's plain hybrid barely beat BM25, and lost paraphrases.** On these 81 queries hybrid is within noise of BM25 (0.667 against 0.660 recall@5), and it finds a third fewer paraphrased answers than dense alone (0.405 against 0.608 recall@5). On the dev split the cause was clear: reciprocal rank fusion rewards a line that sits middling in both lists over one that dense ranks first. Pruning weak BM25 matches before fusion and weighting the channels did not help beyond noise on dev, so I left fusion alone rather than tune it on the test set. With 81 queries, a difference under about 0.05 is three or four queries.
- **Stale facts are solved only when the update is recorded as one.** `memory_supersede` closes the old line, and search stops showing it unless you ask for history or for an earlier date. The 0% is that date filter doing its job, for BM25 and dense alike: the fix is in how facts are written, not in clever ranking. If an agent writes a new value as a plain line, no ranking trick reliably hides the old one: 88% of those queries still show it in v3 as in v2, and the current value comes first a little less often. v3 does not try to hide it. When two lines look like an old and a new value, both are shown and each names the other, for the agent to compare; that note reached 4 of the 15 old values shown. That is why `memory_append` now holds back a second current value for the same `key:` in a file and points the agent at `memory_supersede`, and why `consolidate` flags likely updates across files.
- **Duplicate detection is weak.** Same-key conflicts are found perfectly (8 of 8), but paraphrased duplicates mostly are not (recall 0.19, precision 0.50 to 0.57). Without a model to judge meaning, a threshold cannot separate "says the same thing" from "is about the same thing". Some of the "false" pairs are arguably real duplicates the gold labels missed ("App v2 adds the redesigned onboarding..." and "App v2 scope is redesigned onboarding..."), so precision is if anything understated. Consolidation reports these and only ever edits near-exact copies.
- **The privacy filter misses some things.** On 107 labelled lines it never refused a harmless one (precision 1.000) but caught 82% of what it should (government ids 4 of 7, personal health 7 of 10). It is a safety net, not a guarantee.
- **Rerank wins on test, but I did not turn it on.** The cross-encoder fixes most of the paraphrase gap (0.676 recall@5 on paraphrases) and gives the best scores overall. But it was within noise on the dev split, where the decision had to be made, it hurts alias queries (MRR 0.542 against 1.000) and v1-style unrecorded updates, and it adds a model call to every search. So it is off unless you set `RERANK = "on"` on the Worker: the numbers are here for you to decide. The benchmark uses a local int8-quantised copy of the same model; the live check below ran Workers AI's own copy on the test split and got the same recall@5 (0.802) and a slightly higher MRR (0.711).

### Checked on real Cloudflare services

On 9 December 2026 the production adapters, the self-filling index and the search code ran against real Workers AI, Vectorize and KV, through a short-lived test Worker with its own index and namespace (deleted afterwards; no real memory involved). The deploy and delete steps are at the top of `scripts/live-check/proxy-worker.js`; `node scripts/live-check/run.ts` then reproduces the check and writes [bench/results/live-check.json](bench/results/live-check.json).

| Test split, 81 queries | Local benchmark recall@5 / MRR | Live on Cloudflare recall@5 / MRR |
|---|---|---|
| BM25 | 0.660 / 0.603 | 0.660 / 0.603 |
| Dense | 0.728 / 0.575 | 0.728 / 0.571 |
| Hybrid | 0.667 / 0.626 | 0.679 / 0.639 |
| Hybrid + rerank | 0.802 / 0.692 | 0.802 / 0.711 |

- **The index fills itself.** From empty, 8 reconcile passes indexed all 41 files (515 searchable entries), each pass within its 40-subrequest budget (at most 37). Since 26 December 2026 a pass may make 900 calls, so the same corpus should take one pass; that has not been measured live. Vectorize reported all 515 vectors about 3 minutes after the last pass.
- **Embeddings match.** Workers AI and the local model agree to a cosine similarity of 0.992 or more on 60 lines (mean 0.996), so the local benchmark stands in fairly for production.
- **New facts are found by meaning after about 2 minutes.** A line added with `memory_append` was returned by dense search 117 seconds after the write, the time Vectorize took to apply it. Keyword search reads the committed file, so it finds a new line at once (by design; not timed here).
- **CPU and subrequests inside Workers (10 December 2026).** A second test Worker ran the repo's own code inside workerd, with the corpus bundled in place of a GitHub repo, and Cloudflare's analytics measured CPU per request (an adaptively sampled dataset, so the figures are estimates; every route also pays a 0.85 ms in-memory store baseline) (results in [bench/results/workers-cpu.json](bench/results/workers-cpu.json); deploy and run steps at the top of `scripts/live-check/measure-worker.ts`). Median CPU per request: a cached lexical search 4.1 ms, a hybrid search 5.2 ms, a `memory_append` that also embeds and indexes the line 3.6 ms, the first lexical search after a write 47 ms (37 to 72), a 61 KB `memory_write` 21 ms, and a reconcile pass 25 ms (up to 69; 6 of the 7 passes, as the first ran in a smoke test). Reconcile passes ran inside workerd at 23 to 36 subrequests by the code's own count, which counts every Workers AI, Vectorize and KV call against its budget of 40; Cloudflare's analytics counted fewer (33 across the 6 passes, 1 per hybrid search and per append), so the budget is conservative. None of the 230 requests recorded in the results file failed.
- **Not covered:** the OAuth and GitHub paths; and which Workers plan the test account is on, which the check could not see, so it shows CPU use, not whether the free plan's 10 ms limit was enforced.

## What it looks like

Real output of [`node scripts/demo.ts`](scripts/demo.ts) on the benchmark corpus (file versions left out for width):

```text
> memory_search "when is the app v2 launch?"
3 results for "when is the app v2 launch?":
1. projects/app-v2-launch/profile.md:14 [stated] Feature freeze for app v2 is 12 January 2027. (at 2026-10-27) id:Lf567bdcc
2. projects/app-v2-launch/profile.md:22 [inferred] The v2 onboarding rebuild is the biggest risk to the February date. (at 2026-10-20) id:L1150acc6
3. projects/app-v2-launch/profile.md:13 [stated] App v2 launches on 9 February 2027, after the Sleep Coach clinical sign-off and the onboarding rebuild. (at 2026-10-27) id:L348c7fec

> memory_search "when is the app v2 launch?" as_of 2026-07-01
3 results for "when is the app v2 launch?" as of 2026-07-01:
1. projects/app-v2-launch/profile.md:12 [stated] App v2 launches on 29 September 2026 because the Apple Watch app needed a longer HealthKit review. (at 2026-05-12) id:L9c4fa4de (current until 2026-10-27, then L348c7fec)
2. projects/app-v2-launch/profile.md:18 [stated] App v2 scope is redesigned onboarding, Sleep Coach, an Apple Watch app and home screen widgets. (at 2026-01-20) id:Lafa55777
3. projects/app-v2-launch/profile.md:1 App v2 (Snoozly 2.0, codename Dawn): scope, launch date, slips and beta metrics. Read for launch, release or v2 scope questions.

> memory_supersede projects/sleep-coach/topics/pricing.md L6e52e815
Superseded L6e52e815 in projects/sleep-coach/topics/pricing.md with Lf69ce357. The old line stays as history, current until 2026-12-01.

> consolidate (dry run)
8 facts written more than once, 8 same-key conflicts, 7 possible updates, 217 facts and files past review
```

On the Worker, each successful write is one commit in your private repo, with trailers saying who wrote it:

```text
memory: memory_supersede projects/sleep-coach/topics/pricing.md

Memory-Client: claude-work
Memory-User: <your-github-login>
Memory-Tool: memory_supersede
```

## Try v2 in five minutes, no account and no key

Node 22.18 or later. `scripts/demo-docs.ts` needs no model. The first benchmark run downloads two models into `.cache/`: the embedding model (34 MB) and the reranker (296 MB), so allow a few minutes on a slow connection. `consolidate --dense` keeps its own copy of the embedding model in `~/.cache/mcp-commonplace` (or `$MCP_COMMONPLACE_CACHE`), a second 34 MB download.

```sh
git clone https://github.com/boscofoulsham/mcp-commonplace
cd mcp-commonplace
npm ci
node scripts/demo-docs.ts   # documents and files, with in-memory stand-ins for GitHub and R2 (no download)
npm run bench               # all five suites (downloads the models); rewrites bench/results/latest.md and latest.json (both tracked)
node scripts/demo.ts        # the transcript above
node src/cli/main.ts consolidate --dir bench/corpus --dense   # the tidy-up report, as a dry run
```

To run your own server, see the [Quick start](#quick-start-about-15-minutes) below.

## Why

- **Public method, private data.** This repository is the code. Your memory lives in a separate private repo that you own and can read without any special tooling.
- **Memory you can audit.** Every write is a git commit. You can diff it, revert it and run `git log --grep "Memory-Client: grok"` to see what one client wrote.
- **Cheap to run.** Request, KV and storage use fit the Cloudflare Workers and KV free plans for one person. CPU does not always fit the free plan's 10 ms: searches take about 4 to 5 ms on Workers once the Worker is warm, but the first search after a write takes about 47 ms (measured, see [Limits](#limits)).
- **Small attack surface.** An allowlist of GitHub user ids, one storage repo, no admin surface (see [SECURITY.md](SECURITY.md)).

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C1[Claude personal]
    C2[Claude work]
    C3[Claude Code]
    C4[Grok]
  end
  subgraph Worker["Cloudflare Worker"]
    OP["OAuthProvider<br/>(our OAuth server)"]
    MCP["/mcp<br/>createMcpHandler"]
    OP --> MCP
  end
  KV[("KV<br/>OAuth state only")]
  GH["GitHub OAuth<br/>(identity only)"]
  API["GitHub API"]
  REPO[("Private memory repo<br/>markdown + git history")]

  C1 & C2 & C3 & C4 -->|"Streamable HTTP + OAuth 2.1"| OP
  OP <--> KV
  OP -->|"sign in once"| GH
  MCP -->|"fine-grained token"| API --> REPO
  AI["Workers AI<br/>embeddings, rerank<br/>(optional)"]
  VEC[("Vectorize<br/>rebuildable cache<br/>(optional)")]
  MCP -.-> AI
  MCP -.-> VEC
  R2[("R2 bucket<br/>file bytes<br/>(optional)")]
  FR["/files/<br/>signed URLs"]
  MCP -.-> R2
  FR -.-> R2
  SH["Agent shell<br/>(curl)"] -.->|"PUT / GET"| FR
```

Clients speak OAuth 2.1 with PKCE to the Worker, which is its own authorisation server. GitHub OAuth is used only to learn who you are, once per sign-in. Memory stays in Git: KV holds hashed tokens, grants and registered clients. Hybrid search is optional and needs three more bindings (Workers AI, a Vectorize index and a second KV namespace for index manifests); without them the Worker serves lexical search, makes the same GitHub calls as v1 apart from one extra read before a `memory_write` overwrite, and needs no new bindings. What hybrid search sends to Cloudflare is spelled out in [SECURITY.md](SECURITY.md#v2-hybrid-search-and-consolidation). Stored files are optional too: an R2 bucket holds the bytes, Git holds their metadata, and the bytes travel over short-lived signed URLs rather than through tool calls ([docs/architecture.md](docs/architecture.md)).

## How v2 search works

```text
query ──► BM25F over fact text, heading, file name, aliases, description ─┐
      └─► dense: bge-small-en-v1.5 vectors, cosine ───────────────────────┤
                                                                          ├─► RRF (k 60) ─► rerank (Worker, opt-in) ─► small ranking features ─► results
lines not current on as_of (default today) are filtered out first ──────┘
```

- **Lexical** is BM25F with field weights (a match on a file's name or alias counts twice a match in a fact; descriptions count half) and v1's alias synonyms, so "CS" finds the customer-support file. It needs no model and is what a Worker without the AI binding serves.
- **Dense** uses the same model in both places: Workers AI `@cf/baai/bge-small-en-v1.5` on the Worker and its ONNX copy through transformers.js in Node (CLI, stdio, tests, benchmark). One caveat: the Node copy uses quantised weights; on 60 lines its vectors agree with Workers AI's to a cosine similarity of 0.992 or more (see the live check).
- **Fusion** is reciprocal rank fusion, which merges rankings without pretending BM25 scores and cosines are comparable. Ranking features (provenance, recency, a stale penalty) can only reorder results whose fused scores are within about 5% of each other.
- **Indexing is incremental.** After each write only the changed lines are re-embedded; embeddings are cached by content hash. On the Worker, a fresh deployment fills its own index in the background after the first search, up to 2,500 lines a pass, so nobody has to run a command. Git is canonical and every index can be thrown away and rebuilt.
- **Consolidation** (`mcp-commonplace consolidate --dir <clone>`) is a deterministic "sleep-time" pass: duplicates, same-key conflicts, likely updates and lines past review, written up in plain English. No model is used unless you pass `--dense`, which uses the embedding model only to compare lines for similar meaning, never to write text; the report and commit message name it. With `--apply` it commits proposed edits on a new branch cut from the tip of the base branch (HEAD must be at that tip), with `--open-pr` it opens a pull request; it never writes to the base branch.

The design, with the reasons for each choice, is section 7 of [docs/DESIGN.md](docs/DESIGN.md); the sources behind it are in [docs/research-v2.md](docs/research-v2.md).

## Tools

| Tool | Purpose |
|---|---|
| `memory_list` | List files with name, description, version, updated date and line count; filter by prefix, `type` or `stale_only`. Documents and stored files are listed with their own `type` |
| `memory_read` | Read a file with line numbers, frontmatter and version; paginated. v2: line ids and temporal metadata per fact, `as_of` marks lines that were not current on a date |
| `memory_search` | Ranked lines across all files, saved documents and stored files' extracted text (at most 3 hits from any one document or file; `type` filters), with type, path, line, line id and version. v2: hybrid or lexical `mode`, `as_of` for what was true on a date, `include_history` for replaced lines, per-channel ranks in `structuredContent`. v3: `also` for other phrasings, and similar lines name each other (`compare_with`) so the agent can compare them; nothing is hidden for its wording |
| `memory_write` | Create a file, or overwrite one when given its current `version` |
| `memory_append` | Add fact lines to a file (creates it if missing); no version needed. v2: a line whose `key:` already has a current value is held back with a hint to use `memory_supersede`. v3: `possible_updates` names older lines of the file that the new one may replace |
| `memory_str_replace` | Replace one exact, unique occurrence of text; needs `version` |
| `memory_supersede` | v2: record that a fact changed. One commit closes the old line (`until`, `superseded_by`) and adds the new one after it (`supersedes`); nothing is deleted. v3: `stored_line_id` names a line that already has the new text, such as one just appended, to use instead of a second copy |
| `memory_delete` | Delete a file; needs `version` |
| `log_handback` | Append a `markscheme.handback/v1` record at the end of a task |
| `log_outcome` | Append a `markscheme.outcome/v1` record when the result of earlier work is known |
| `memory_brief` | v3: one call that starts a task. The rules, preferences, facts, lessons and open runs that matter for it, each with its source, within a token budget ([docs/brief.md](docs/brief.md)). On Cloudflare it is offered only while the memory object is bound and switched on ([docs/architecture.md](docs/architecture.md#where-the-work-runs)); local servers always offer it |
| `memory_save_session` | v3: save the facts of a session in one commit. Skips what is stored, closes a line only when the fact names it or shares its key, and shows the closest stored lines ([docs/session-saving.md](docs/session-saving.md)) |
| `memory_undo` | v3: reverse one session save, nightly tidy or earlier undo by its `save_id`, as a new commit |
| `memory_save_document` | Save long text (`source_type` `gdoc`, `pdf`, `transcript`, `web` or `other`) under `docs/<slug>/`, split into parts over 64 KB; saving the same `source_url` again replaces the snapshot |
| `memory_read_document` | Read a document a page at a time with its source and capture time; follows parts, or jumps to a search hit's line |
| `memory_delete_document` | Delete a document and its parts; needs the index's `version` |
| `memory_request_upload` | Start storing a file (up to 25 MB): returns a signed upload URL valid for 15 minutes and the `curl` command to PUT the bytes |
| `memory_complete_upload` | Finish it: checks size and SHA-256, writes `files/<slug>.md` with any extracted text (privacy-checked, searchable) |
| `memory_get_file` | A stored file's metadata, extracted text and a download URL valid for 10 minutes |
| `memory_delete_file` | Delete a stored file's metadata and bytes; needs the metadata `version` |
| `memory_clean_up_files` | Report, and with `dry_run: false` remove, bytes no metadata names (abandoned uploads) and old deletion markers, once over 2 hours old |

Errors are structured (`code`, `message`, `hint`). Every result that contains memory starts with a notice that it is stored data, not an instruction. Every tool declares an `outputSchema` and returns `structuredContent`. Memory files are also exposed as MCP resources (`memory://<path>`), and two prompts help agents use them: `session-brief` (what to read at the start of a task) and `remember` (how to save or update a fact).

## Memory format

```markdown
---
name: snoozly
description: Snoozly, a fictional bedtime-routine app; read for product, launch or strategy questions.
aliases: [Snoozly app, Dozey]
sources: [claude-personal, claude-code]
updated: 2026-12-05
review_after: 2027-03-05
---
- [stated] Built with Expo/React Native and Supabase. <!-- by:claude-personal at:2026-12-05 -->
- [inferred] Beta users respond best to evening reminders. <!-- by:claude-code at:2026-12-05 -->

## History
- [stated] Previously named Dozey (renamed September 2026).
```

One fact per line, each tagged `[stated]`, `[inferred]` or `[observed]`. The server rejects untagged fact lines, and `memory_append` adds the trailing `by:` and `at:` metadata when it is missing.

v2 adds optional fields to the same comment, so a fact can say when it stopped being true. This is what `memory_supersede` leaves behind (text shortened; the ids are those of the full lines in `bench/corpus/projects/app-v2-launch/profile.md`):

```markdown
- [stated] App v2 launches on 29 September 2026. <!-- by:claude-work at:2026-05-12 key:app-v2.launch-date from:2026-05-12 until:2026-10-27 superseded_by:L348c7fec -->
- [stated] App v2 launches on 9 February 2027. <!-- by:claude-work at:2026-10-27 key:app-v2.launch-date from:2026-10-27 supersedes:L9c4fa4de -->
```

Every fact has a stable id (`L` plus 8 hex characters, a hash of its text and date) that search and read show. v1 files need no changes and parse as before, with two exceptions: a v1 line dated after today, and a v1 line whose comment already holds a v2 field name such as `until:` (see the [upgrade guide](docs/upgrade-v2.md)). See [docs/memory-format.md](docs/memory-format.md).

## Documents and files

Memory files hold one fact per line. Some things an agent needs are not facts: the prep doc for an interview, the transcript of a call, a signed PDF. These now live beside memory, readable by any agent on any account.

- **Documents** are text. The agent extracts it (exports the Google Doc, runs `pdftotext`, transcribes the call) and calls `memory_save_document`. The server keeps it as plain Markdown under `docs/<slug>/`, splits text over 64 KB into numbered parts, runs the privacy filter over every line, commits every part in one commit, and indexes it for search. Saving the same `source_url` again replaces the snapshot; Git keeps the old one. Live Google Docs are not synced: a document is a snapshot with a capture time.
- **Files** are bytes, kept in a private R2 bucket with their metadata (size, SHA-256, any extracted text) in `files/<slug>.md`. A tool call cannot carry a 20 MB PDF, so `memory_request_upload` returns a signed URL that accepts exactly that file for 15 minutes, the agent PUTs it with `curl`, and `memory_complete_upload` checks it and records it. `memory_get_file` returns a 10-minute download URL. Images and scans with no extracted text are stored but flagged as not privacy-scanned, because the server cannot read them.
- **Search stays about facts.** A transcript has hundreds of passages on the same topics as your facts, so `memory_search` returns at most 3 hits from any one document or file, and `type` narrows a search to memory, documents or files. Benchmark suite 5 measures this: with lexical search and three long documents added, fact recall@5 keeps 97% of its value (0.642 against 0.660 on the test split), 12 questions about the documents all find them, and 12 topic questions that a memory file answers find that file 0.917 of the time with the cap and 0.583 without it. With hybrid search, fact recall@5 does not drop (0.846 alone, 0.852 with the documents), topic questions find their file every time with the cap (0.667 without), and all 12 document questions find their document ([bench/README.md](bench/README.md#suite-5-documents)).

Real output of [`node scripts/demo-docs.ts`](scripts/demo-docs.ts), which runs the tools against in-memory stand-ins for GitHub and R2 (versions and signed tokens left out):

```text
> memory_save_document {"title":"Thornley round 2 prep","description":"Prep notes for the Thornley round 2 interview","source_url":"https://docs.google.com/document/d/abc123/edit","source_type":"gdoc","text":"<84 characters>"}
Saved docs/thornley-round-2-prep/index.md: "Thornley round 2 prep", 84 bytes in one file.

> memory_save_document {"title":"Pilot call","description":"Pilot call transcript","source_url":"urn:call:pilot-2026-12-12","source_type":"transcript","text":"<370888 characters>"}
Saved docs/pilot-call/index.md: "Pilot call", 370888 bytes in 6 parts.

> memory_search {"query":"procurement sign off"}
2 results for "procurement sign off":
1. (document) docs/pilot-call/part-004.md:1034 …onboarding and churn in the pilot. Speaker B: turn 4199 about onboarding and churn in the pilot. Speaker A: the procurement team signs off anything over 10k. Speaker B: turn 4201 about onboarding and churn in the pilot. Speaker A: turn…
2. (document) docs/thornley-round-2-prep/index.md:17 Ask about the procurement workflow. Bring the pricing teardown.

> memory_request_upload {"filename":"Board deck.pdf","mime_type":"application/pdf","size":29,"sha256":"09b0bce6861792a6aeedd291eb35db151d2aee735a8c8e74c2499a24446db240"}
Upload URL ready for files/board-deck.md (expires 2026-12-13T10:15:00.000Z).
1. Upload the bytes:
curl --fail-with-body -X PUT -H 'Content-Type: application/pdf' --data-binary @'<path to Board deck.pdf>' 'https://mcp-commonplace.example.workers.dev/files/upload/<token>'
2. Then call memory_complete_upload with this upload_id and a description (and extracted_text if you have it):
<upload_id>

$ curl -X PUT ... (HTTP 201)

> memory_complete_upload {"upload_id":"<upload_id>","description":"Board deck for the December meeting","extracted_text":"Board deck. Revenue grew in the pilot."}
Stored Board deck.pdf (29 bytes, application/pdf) as files/board-deck.md.
The privacy filter checked the extracted text only, not the file's bytes.

> memory_list {}
3 files:
- docs/pilot-call/index.md | document: Pilot call | transcript | captured 2026-12-13T10:00:00.000Z | 6 parts
  Pilot call transcript
- docs/thornley-round-2-prep/index.md | document: Thornley round 2 prep | gdoc | captured 2026-12-13T10:00:00.000Z | one file
  Prep notes for the Thornley round 2 interview
- files/board-deck.md | file: Board deck.pdf | application/pdf | 29 bytes
  Board deck for the December meeting
```

What has and has not been run: every tool is tested in Node against in-memory and fake stores. `node scripts/files-check/run.ts` also runs the `/files/` routes and the R2 adapter inside workerd with Cloudflare's local R2 simulation, checksum refusal included. Cloudflare's hosted R2 has not been tried.

Formats and rules: [docs/memory-format.md](docs/memory-format.md#documents). Turning on file storage takes an R2 bucket and one secret: [docs/setup.md](docs/setup.md#13-optional-file-storage-r2).

## Quick start (about 15 minutes)

You run your own copy: your own server, your own private memory. Nobody else, including me, can read it.

**You need:** a GitHub account, a free [Cloudflare account](https://dash.cloudflare.com/sign-up), [Node 22.18 or later](https://nodejs.org) (check with `node -v`), a terminal on macOS or Linux (on Windows, use WSL or the [manual steps](docs/setup.md)), and Claude Pro, Max or Claude Code.

### 1. Make a private repo for your memory

On GitHub, click **+** > **New repository**. Name it `memory`, choose **Private**, tick **Add a README file**, then click **Create repository**.

### 2. Make a token that can only touch that repo

GitHub > your profile picture > **Settings** > **Developer settings** > **Personal access tokens** > **Fine-grained tokens** > **Generate new token**.

- **Repository access:** Only select repositories, then pick `memory`.
- **Permissions:** Repository permissions > **Contents: Read and write**.
- Click **Generate token** and copy it somewhere safe. You paste it in step 4.

### 3. Get the code and run the setup script

```sh
git clone https://github.com/boscofoulsham/mcp-commonplace.git
cd mcp-commonplace

# Your numeric GitHub id (the number on the "id" line, not your username)
curl -s https://api.github.com/users/YOUR-GITHUB-USERNAME | grep '"id"'

scripts/setup.sh --github-id YOUR-NUMERIC-ID --memory-repo YOUR-GITHUB-USERNAME/memory
```

A browser tab opens to sign in to Cloudflare: approve it. The script then installs, deploys and prints your server address, for example `Worker URL: https://mcp-commonplace.your-name.workers.dev`. Keep the terminal open: it waits for you in the next step.

### 4. Create the GitHub sign-in app, then paste three values

When the terminal asks for `GITHUB_CLIENT_ID`, go to GitHub > **Settings** > **Developer settings** > **OAuth Apps** > **New OAuth App**:

- **Application name:** `mcp-commonplace`
- **Homepage URL:** your Worker URL from step 3
- **Authorization callback URL:** your Worker URL with `/callback` on the end
- Click **Register application**.

Back in the terminal, paste each value when asked (they stay hidden as you type):

1. `GITHUB_CLIENT_ID`: the **Client ID** on the app's page.
2. `GITHUB_CLIENT_SECRET`: click **Generate a new client secret** and copy it.
3. `MEMORY_GITHUB_TOKEN`: the token from step 2.

It finishes with `OK: ... answers 401` and your **connector URL** (your Worker URL with `/mcp` on the end). The 401 is correct: it means the server wants you to sign in.

### 5. Connect Claude

- **claude.ai (Pro or Max):** Customize > Connectors > **+ Add** > **Add custom connector**. Name it `commonplace` and paste your connector URL. For the OAuth client, choose **Register automatically**. Click **Add**, then **Connect**, sign in with GitHub, keep the label `claude-personal` and approve.
- **Claude Code:** run `claude mcp add --transport http --scope user commonplace YOUR-CONNECTOR-URL`, start `claude`, type `/mcp`, pick `commonplace` and sign in.

Team and Enterprise plans, Grok and the labels: [docs/clients.md](docs/clients.md).

### 6. Try it

1. In Claude: *"Save to my commonplace memory that my favourite coffee is a flat white."*
2. In a new chat: *"Check my memory: what's my favourite coffee?"*
3. Open your `memory` repo on GitHub. The fact is there, as a commit.

To make Claude use it in every chat, paste the [suggested standing instruction](docs/clients.md#suggested-standing-instruction) into Claude's personal preferences, or into `CLAUDE.md` for Claude Code.

### If something goes wrong

| What you see | Fix |
|---|---|
| `--github-id must be your numeric GitHub id` | Use the number from the `"id"` line in step 3, not your username. |
| GitHub says the redirect URI is not associated with the app | The OAuth app's callback URL must be exactly your Worker URL plus `/callback`. Edit it on GitHub. |
| "This GitHub account is not allowed on this server" | You signed in with a different GitHub account from the id you gave. Sign in as that account, or rerun step 3 with the right id. |
| `Unexpected HTTP 500` at the end of the script | Run `npx wrangler tail -c wrangler.local.toml`, open your connector URL in a browser, and read which setting is missing. |
| Claude can't connect | Check the connector URL ends in `/mcp` and the OAuth client is **Register automatically**. To change auth settings, remove the connector and add it again. |

Every step by hand, plus rotating tokens and removing everything: [docs/setup.md](docs/setup.md).

## Connecting clients

| Client | Where |
|---|---|
| Claude Pro or Max | `Customize > Connectors` > **+ Add** > **Add custom connector**, OAuth client **Register automatically** |
| Claude Team or Enterprise | An Owner adds it under `Organization settings > Connectors > Add > Custom > Web`; each member clicks **Connect** |
| Claude Code | `claude mcp add --transport http --scope user commonplace https://<worker>/mcp`, then `/mcp` to sign in |
| Grok | grok.com/connectors > **New Connector** > **Custom** (documented by xAI, not yet tested), or paste the [brief](#importer-and-grok-brief) |

Each connection signs in separately and gets a label on the consent page (`claude-personal`, `claude-work`, `claude-code`, `grok`), so every commit says which client wrote it. Details and a suggested standing instruction for agents: [docs/clients.md](docs/clients.md).

## Security model

- An allowlist of numeric GitHub user ids, checked at sign-in and again on every request.
- A redirect host allowlist, the OAuth library's consent helpers (confused-deputy protection) and PKCE S256.
- Tokens hashed in KV, props encrypted, 8-hour access tokens; the GitHub OAuth token is never stored.
- A fine-grained storage token limited to one repo, held as a Worker secret.
- A privacy filter on every write that refuses secrets, card numbers, bank and government ids, and personal health records. It is pattern based (regexes, checksums and word lists), so it is a safety net, not a guarantee.
- Saved documents go through the same privacy filter, line by line. Stored files' bytes sit in a private R2 bucket reached only through upload and download URLs that are signed, short-lived, scoped to one file and re-checked against the allowlist on every use; downloads are always attachments. The server cannot scan inside images or binary files, and says so ([SECURITY.md](SECURITY.md#documents-and-stored-files)).
- Memory is labelled as data on read and common injection markers are refused on write. Prompt injection through memory is reduced, not solved; [SECURITY.md](SECURITY.md) says what remains.

## Limits

| Limit | Value |
|---|---|
| Workers free plan | 100,000 requests a day, 10 ms CPU per request, 50 subrequests and 1,000 calls to Cloudflare's own services per invocation |
| KV free plan | 100,000 reads and 1,000 writes a day; a sign-in costs about 6 writes and a token refresh about 2 (estimates) |
| Tool results | Capped here at 45,000 characters and paginated. That keeps results inline in Claude Code, which moves text over 50,000 characters to a file; claude.ai accepts about 150,000 |
| File size | 64 KB per memory file, 2,000 characters per line |
| Documents | 1,000,000 bytes of text each (about 16 parts of up to 64 KB), saved in one commit. CPU in Node on 13 December 2026 (median of 5 saves of a transcript, in-memory store): 28 ms to save 64 KB, 72 ms for 256 KB, 205 ms for 1 MB, and 10, 38 and 120 ms for the first search after each. All are over the free plan's 10 ms, so on the free plan large saves and the first search after them can be cut off (a cut-off save writes nothing, because it is one commit); the paid plan's limit is 30 seconds. Documents are in the GitHub snapshot that list and search fetch, so many large documents make that request bigger |
| Stored files | 25 MB each; upload URLs last 15 minutes, download URLs 10; the extracted text kept in metadata is capped at about 60 KB |
| GitHub API | 5,000 requests an hour per token; a write is about 2 calls, a search 1 |
| CPU per request | Measured on Workers on 10 December 2026 with the 41-file benchmark corpus ([bench/results/workers-cpu.json](bench/results/workers-cpu.json)), median per request: cached lexical search 4.1 ms, hybrid search 5.2 ms, `memory_append` with indexing 3.6 ms, the first lexical search after a write (or on a new UTC day) 47 ms, a 61 KB `memory_write` 21 ms, a reconcile pass 25 ms (of at most 200 lines; passes are larger now and belong in the memory object); the slowest request in the cached lexical and hybrid search phases (119 and 84 ms) was the first in a fresh isolate, which builds the search index. Ordinary searches and appends measured under the free plan's 10 ms in this test, which left out OAuth, MCP framing and the GitHub fetch, so real requests cost more (the p90s of hybrid search and append, 7.2 and 7.5 ms, are already close). The first search after each write, large writes and index-filling passes measured well over 10 ms, and more so on larger repos. Cloudflare tolerates an occasional overrun but ends a Worker that keeps going over with Error 1102, so on the free plan the first search after a write can fail and index-filling passes may be cut off before hybrid search is ready; the paid plan's default limit is 30 seconds. `node scripts/cpu-search.ts` gives a local estimate in Node |
| Hybrid search (optional) | Workers AI free allowance is 10,000 neurons a day; Vectorize free tier stores 5 million dimensions, about 13,000 lines at 384 dimensions (both checked 9 Dec 2026, see [docs/research-v2.md](docs/research-v2.md)) |

Search, list, the brief and session saving use one GitHub GraphQL request for all memory files and documents (not `evals/`), cached in the Worker for 30 seconds and dropped after any write. The parsed search index is cached per snapshot, so repeated searches do not re-parse the tree.

## Local stdio mode

The same tools run locally over stdio against the same GitHub repo, so local and remote never diverge. Node 22.18 or later (the CLI is TypeScript run directly, with no build step):

```sh
export MEMORY_GITHUB_TOKEN=...   # fine-grained token for the memory repo
node src/cli/main.ts stdio --repo owner/name
```

In v2 the stdio server loads the local embedding model in the background and switches from lexical to hybrid search once the index is built; it never blocks start-up. `--lexical` skips the model. The model and embedding cache live in `~/.cache/mcp-commonplace` (or `$MCP_COMMONPLACE_CACHE`); `node src/cli/main.ts reindex --dir <clone>` builds the index ahead of time. The Claude Code registration command is in [docs/clients.md](docs/clients.md#local-stdio-mode-for-claude-code).

## Importer and Grok brief

```sh
# Import a Claude memory export into a clone of your private repo, then review the diff and push
node src/cli/main.ts import ./claude-export --out ../memory --report import-report.md

# Print a plain-text brief (default 1,500 characters) to paste into Grok's custom instructions
node src/cli/main.ts brief --dir ../memory --max-chars 1500
```

`import` accepts a Claude memory export as it is and runs the privacy filter. It skips files it refuses, says so in the report, and supports `--dry-run`. `brief` shows only facts that are current today, leaves out lines under a `## History` heading, also takes `--repo owner/name` instead of `--dir`, leaves out lines with contact details unless you pass `--include-contact`, and `--copy` copies it to the clipboard on macOS. Run `node src/cli/main.ts --help` for every option. Brief output for the example repo:

```text
About me (from my memory, as of 2026-12-05):
- Alex Example is a solo founder and developer based in Bristol, UK.
- Works in TypeScript, mostly on Cloudflare Workers and Expo/React Native.
- Runs one product company, Snoozly, alongside a part-time consulting day.
- Prefers to decide quickly and revisit later rather than wait for perfect information.
- Use British English and never use em dashes.
...
```

## MCP spec support

v2 serves both protocol eras from one server: 2025-era clients (`initialize`, up to 2025-11-25) and 2026-07-28 clients (stateless requests, `server/discover`), with the same tools in the same order on both, tested through the real Worker handler. Every tool has an `outputSchema`; lists and reads carry cache hints on the 2026 wire. Not supported: the tasks extension (the SDK has none), and client ID metadata documents, which stay off on purpose. The full table, with evidence for each row, is [docs/spec-support.md](docs/spec-support.md).

## Upgrading from v1

Nothing in your memory repo needs to change: v1 files parse as before, with two exceptions (see the upgrade guide), and v2 tools add optional inputs and fields. Some writes are stricter and lines dated after today are hidden until that date (see the upgrade guide). Deploying v2 without the optional bindings gives you BM25 search, `memory_supersede` and `as_of`; adding three bindings (Workers AI, a Vectorize index and a KV namespace for the index) turns on hybrid search. A machine that only deploys the Worker can skip the local models with `npm ci --omit=optional`; `npm run build:check` and the deploy still work, but `npm run check` then fails, because its type check and model tests need them. Step by step, with rollback: [docs/upgrade-v2.md](docs/upgrade-v2.md).

## How I run my own work on this

This is the shared memory behind my own agents: Claude on two accounts, Claude Code and Grok all read and write one private repo through it. My live server stays on v1 until I upgrade it myself with the checklist in the upgrade guide; nothing here was tested against my real memory, and the benchmark uses only the fictional Snoozly corpus.

## How it pairs with markscheme

[markscheme](https://github.com/boscofoulsham/markscheme) is the eval half. Agents call `log_handback` when they finish a task and `log_outcome` when the result is known; the records land in `evals/handbacks/YYYY-MM.jsonl` and `evals/outcomes/YYYY-MM.jsonl` in your memory repo. A weekly markscheme run scores them and appends lessons as `[observed]` lines to `topics/agent-lessons.md`, which agents read at the start of the next task. The memory server works without markscheme.

## Design decisions

- **GitHub as storage.** Versioned, diffable, auditable and free. Every write is a commit, conflicts are detected by blob SHA, and you can clone, grep or edit the memory with ordinary tools. A database would need its own history, backup and review story.
- **Stateless `createMcpHandler`.** Cloudflare's `McpAgent` is deprecated and feature-frozen. The stateless handler needs no Durable Objects and no sessions, which fits the free plan and keeps each request independent.
- **Our own OAuth server in front of GitHub.** MCP clients need an authorisation server with discovery, dynamic client registration and PKCE, which GitHub OAuth apps do not offer. Fronting GitHub also lets the server issue short-lived tokens, re-check the allowlist on every request and use the library's consent helpers instead of hand-rolled ones.

- **Update on write, not ranking magic.** Stale facts are where memory systems fail. Closing the old line when the new one is written is cheap and exact; hoping ranking buries it is neither (the benchmark shows the difference: 0% against 88% stale leaks).
- **The benchmark before the features.** The corpus and queries were written by agents that never saw the search code, tuning used only the dev split, and every benchmark number in this README comes from `npm run bench`.
- **No model in the write path, and none in consolidation unless you pass `--dense`**, which uses an embedding model only to compare lines. Date arithmetic and similarity thresholds are deterministic and testable. Where only a model could do better (paraphrased duplicates), the README says so rather than pretending.

More: [docs/architecture.md](docs/architecture.md) and the full design note, [docs/DESIGN.md](docs/DESIGN.md).

## Development

```sh
npm ci
npm run check        # typecheck, lint and tests (the first run downloads both models, about 330 MB)
npm run build:check  # bundles the Worker without a Cloudflare account
npm run bench        # the six benchmark suites; see bench/README.md
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Licence: [MIT](LICENSE).
