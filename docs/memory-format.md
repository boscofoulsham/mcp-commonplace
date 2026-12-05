# Memory format

Reference for the files in your private memory repo.

## Layout

```
profile.md                     who I am
preferences.md                 how I want agents to work
areas/<slug>.md                ongoing responsibilities
people/<slug>.md               one file per person
topics/<slug>.md               interests and reference; topics/agent-lessons.md holds eval lessons
projects/<slug>/...            project-scoped memory, same layout inside
evals/handbacks/YYYY-MM.jsonl  written only by log_handback
evals/outcomes/YYYY-MM.jsonl   written only by log_outcome
evals/reports/YYYY-Www.md      weekly reports from markscheme
```

## Path rules

Enforced on every tool call:

- Lowercase slugs matching `[a-z0-9][a-z0-9-]{0,63}`; `.md` only for memory tools; at most 4 segments; under one of the roots above.
- Rejected: `..` and `.` segments, empty segments, absolute paths, backslashes, percent-encoding, spaces, non-ASCII and control characters, dotfiles.
- `evals/` is not writable by the memory tools. The log tools write there.

## File format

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

1. **One fact per line**, as a list item that starts with a provenance tag.
2. **Provenance tags.** `[stated]`: the user said it. `[inferred]`: an agent concluded it. `[observed]`: derived from evidence such as tests, evals or outcomes. The server rejects untagged fact lines in writes and appends. Headings and blank lines are allowed.
3. **Line metadata** in a trailing HTML comment: `by:<client>` and `at:<YYYY-MM-DD>`. It is invisible when rendered. The server adds it on append if missing, and it is stripped from the Grok brief.
4. **Frontmatter.** `name`, `description` (when to read this file), `aliases` (also search synonyms: a file named `Entrepreneur First` with `aliases: [EF]` makes a search for either term find both), `sources` (clients that wrote here), `updated` (the server sets it), `review_after` (optional). Unknown keys are preserved.
5. **Limits.** 64 KB per file, 2,000 characters per line.

## Staleness

A line's age comes from its `at:` date (the file's `updated` as a fallback). Default review windows: profile 365 days, preferences 180, areas 90, people 365, topics 180, projects 180. `review_after` overrides this per file. `memory_list` with `stale_only=true` lists files past review, and `memory_search` marks stale lines.

## Versions and concurrency

- The version token is the Git blob SHA. `memory_read` returns it.
- `memory_write` (overwrite), `memory_str_replace` and `memory_delete` need the version and fail with `VERSION_CONFLICT` (current version included) if the file changed. Creating a file fails with `ALREADY_EXISTS` if it exists.
- `memory_append` needs no version. Appending commutes, so on a conflict the server re-reads and retries up to 3 times.
- One commit per write. Message `memory: <tool> <path>` with trailers `Memory-Client`, `Memory-User` and `Memory-Tool`.

## Error codes

`INVALID_PATH`, `NOT_FOUND`, `ALREADY_EXISTS`, `VERSION_CONFLICT`, `PRIVACY_REFUSED`, `INVALID_FORMAT`, `TOO_LARGE`, `NOT_UNIQUE`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `FORBIDDEN`. Each comes with a message and a hint.

## Privacy filter

Every write, append and import is checked, and refused with `PRIVACY_REFUSED` naming the category and a redacted snippet:

1. Secrets: private key blocks, common cloud and API token formats, JWTs, `password=` and `token=` assignments, long high-entropy strings.
2. Payment card numbers (13 to 19 digits passing the Luhn check).
3. Bank and government ids: IBANs, UK sort code with account number, National Insurance and NHS numbers, labelled passport numbers.
4. Personal health records about an identifiable person, and any health data in `people/`. Product-level facts are allowed.
5. Injection hygiene: invisible and bidirectional control characters, `<script>`, fake role tags, and classic override phrases.

Contact details are allowed, because the repo is private. The Grok brief leaves them out unless you pass `--include-contact`.

## Compatibility with Claude exports

The importer accepts a Claude memory export as it is: the same frontmatter keys, lines with or without a leading `- `, `[[wikilinks]]`, `## History` sections and `project-<slug>/` folders (mapped to `projects/<slug>/`).
