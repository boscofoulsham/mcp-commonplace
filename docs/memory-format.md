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
docs/<slug>/index.md           a saved document (written only by the document tools)
docs/<slug>/part-NNN.md        its numbered parts, when the text is over 64 KB
files/<slug>.md                a stored file's metadata (written only by the file tools); the bytes are in R2
projects/<slug>/docs/, projects/<slug>/files/   the same, for one project
evals/handbacks/YYYY-MM.jsonl  written only by log_handback
evals/outcomes/YYYY-MM.jsonl   written only by log_outcome
evals/reports/YYYY-Www.md      weekly reports from markscheme
evals/saves/YYYY-MM/<id>.json  one record per session save, undo and tidy; memory_undo reads them
evals/tidy/YYYY-MM.jsonl       what each nightly tidy folded and listed
evals/tidy/keep.json           lines and pairs the tidy leaves alone
```

## Path rules

Enforced on every tool call:

- Lowercase slugs matching `[a-z0-9][a-z0-9-]{0,63}`; `.md` only for memory tools; at most 4 segments; under one of the roots above.
- Rejected: `..` and `.` segments, empty segments, absolute paths, backslashes, percent-encoding, spaces, non-ASCII and control characters, dotfiles.
- `evals/` is not writable by the memory tools. `log_handback` and `log_outcome` write there, and `memory_save_session`, `memory_undo` and the nightly tidy keep their records there ([session-saving.md](session-saving.md)).
- `docs/` and `files/` (and their project copies) are outside the memory layout: `memory_write`, `memory_append`, `memory_read` and the other fact tools refuse those paths with `INVALID_PATH`. Only the document and file tools below write them, so their files never need provenance tags. A project document part has 5 segments (`projects/<p>/docs/<slug>/part-001.md`).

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
3. **Line metadata** in a trailing HTML comment: `by:<client>` and `at:<YYYY-MM-DD>`. It is invisible when rendered. On append the server adds `by:` if missing and always stamps `at:` with today (an `at:` other than today is refused, as are the history fields `until`, `supersedes`, `superseded_by` and `id`, which `memory_append` refuses: `memory_supersede` writes history, and whole-file writes may carry it within the rules in SECURITY.md). It is stripped from the Grok brief. Version 2 adds optional fields to the same comment, described under [v2 metadata](#v2-metadata).
4. **Frontmatter.** `name`, `description` (when to read this file), `aliases` (also search synonyms: a file named `Entrepreneur First` with `aliases: [EF]` makes a search for either term find both), `sources` (clients that wrote here), `updated` (the server sets it), `review_after` (optional, YYYY-MM-DD). Unknown keys are preserved. Writes refuse frontmatter the server would drop or change (see the write rules under [v2 metadata](#v2-metadata)), so YAML comments, tags, numbers in another form such as `1.10`, and control characters other than tab (which would be stored as escapes) are refused rather than lost. The privacy filter checks frontmatter keys and values as YAML decodes them, so an escape cannot hide a secret. YAML anchors and aliases (`&a`, `*a`) are refused too, as are keys that are empty or would collide (`1` and `"1"`). `<<` is an ordinary key: merge keys are not applied. An empty value of an unknown key is stored as `null`; an empty `name` or `description` gets its default, empty `aliases` or `sources` become `[]`, and an empty `review_after` is removed. `memory_append` and `memory_supersede` rewrite the frontmatter they read, so they refuse a file (for example one edited by hand) whose frontmatter has any of these problems, does not parse (a repeated key, say), or holds private data written with escapes, until it is fixed with `memory_str_replace`.
5. **Limits.** 64 KB per file, 2,000 characters per line.

## v2 metadata

Version 2 lets a fact line say when it stopped being true and what replaced it. Everything here is optional and lives in the same trailing comment as `by:` and `at:`. A v1 file needs no change (see the compatibility promise below).

### Fields

A fact line can carry these fields in its trailing comment, in this order when the server writes them: `by:`, `at:`, `id:`, `key:`, `from:`, `until:`, `supersedes:`, `superseded_by:`. Readers accept them in any order.

| Field | Value | Meaning |
|---|---|---|
| `by` | client label | Who wrote the line (v1). |
| `at` | `YYYY-MM-DD` | The day the line was written (v1). |
| `id` | `L` then 4 to 16 lowercase letters or digits, optionally `-2`, `-3` and so on | An explicit line id. Normally absent, because the id is computed (see below). |
| `key` | lowercase `a-z`, `0-9`, `.`, `_`, `-`, starting with a letter or digit, at most 100 characters | A topic key such as `snoozly.launch-date`. Two current lines with the same key in one file are a conflict. |
| `from` | `YYYY-MM-DD` | The day the fact became true. |
| `until` | `YYYY-MM-DD` | The day it stopped being true. Exclusive: the fact is no longer current on that day. |
| `supersedes` | line id | On the new line: the id of the line it replaces. |
| `superseded_by` | line id | On the old line: the id of the line that replaced it. |

A comment that contains none of these fields is left as part of the fact text, exactly as in v1.

Writes are stricter than reads. `memory_append`, `memory_write`, `memory_str_replace` and the `new_line` of `memory_supersede` refuse a fact line whose trailing comment has an `id`, `supersedes`, `superseded_by`, `at`, `from` or `until` value that does not fit the table, such as `id:LABCD`, `superseded_by:Lx-2-3` or the impossible date `from:2099-02-30`. They also refuse a comment that writes one of those fields, `key` or `by` twice (the parser would take the first), and a `key:` value outside the key form. All four refuse a line-break character other than `\n` or `\r\n` (a lone carriage return, U+2028, U+2029, NEL, vertical tab, form feed, U+001C to U+001E or NUL): inside a single fact line or a new file's description, and, for `memory_write` and `memory_str_replace`, anywhere in the content (with the line number) and in any frontmatter value, including one written with a YAML escape. `memory_supersede` refuses an `id:` or an `at:` other than today in `new_line`, as `memory_append` does, and every write refuses a `by:` that is empty or not a plain client name. A new fact line must keep all its words when read back. `memory_append` and `memory_supersede` refuse a metadata comment that holds anything besides the metadata fields listed above (an unknown field such as `src:` counts as other words), and a `<!-- -->` comment inside the text (once the server appends its own comment, the reader would take the first one as the start of the metadata). `memory_write` and `memory_str_replace` refuse new lines (lines the file did not already have) whose metadata comment would drop words, including words between two comments; lines already in the file, and lines inside fenced code blocks, are left as they are. Frontmatter must be `key: value` lines whose keys and values are plain one-line text, numbers, dates, lists or maps, written as the server would store them. Any YAML tag is refused (`!!binary` decodes to something the privacy filter cannot read), as are YAML comments, which would not be kept, and numbers or true/false in another form, which would be rewritten: write `1.10` as `"1.10"` to keep it as text, and `True` as `true`. `name`, `description` and `review_after` take one value (`review_after` a real YYYY-MM-DD date), and `aliases` and `sources` one value or a list of non-empty values; anything else in those fields is refused rather than dropped. `memory_supersede` also refuses to close an old line whose comment holds words besides its metadata fields, since it rewrites that comment from the fields; move the words into the fact with `memory_str_replace` first. A line that was inside a fenced code block counts as new if a whole-file write takes the fence away. As a last check, no write stores a file with a line-break character other than `\n` or `\r\n` anywhere, frontmatter keys included. A `by:` written by the client is kept; the commit trailer is the authoritative record of which client wrote a change. The error (INVALID_FORMAT) names the field, its value and the valid form. Reading stays lenient, so an existing file with such a value still loads, but a whole-file edit to it is refused until that line is fixed.

### Worked example

Snoozly's launch date was 3 March 2027 when it was recorded on 2 November 2026. On 9 December 2026 it moved to 14 April 2027. The `memory_supersede` tool, given the key `snoozly.launch-date` and the new line, writes this in one commit:

```markdown
- [stated] Snoozly launches on 3 March 2027. <!-- by:claude-personal at:2026-11-02 key:snoozly.launch-date from:2026-11-02 until:2026-12-09 superseded_by:L6c1d2885 -->
- [stated] Snoozly launches on 14 April 2027. <!-- by:claude-personal at:2026-12-09 key:snoozly.launch-date from:2026-12-09 supersedes:Le0dd13dc -->
```

The old line keeps its text and its `at:` date, so its id (`Le0dd13dc`) does not change when `until:` and `superseded_by:` are added. The new line's id (`L6c1d2885`) is computed from its own text and date. Nothing is deleted: the old line stays as history, and the Git history of the file records who closed it and when.

Searching today returns only the second line. Searching with `as_of: "2026-12-08"` returns only the first, and `include_history: true` returns both, with the first marked as superseded.

### The line id rule

Every fact line has an id, shown in read and search results and used by `memory_supersede`.

- Computed ids are `L` followed by 8 hexadecimal characters: a 32-bit FNV-1a hash over the line's text and its `at:` date. The text is normalised first: surrounding space trimmed, runs of whitespace collapsed to one space and letters lower-cased. The provenance tag and the comment are not part of it. To compute one by hand, for example when editing a file in a clone, run `node scripts/line-id.ts "<fact text>" <at-date>`.
- Adding or changing metadata (`until`, `superseded_by`, `key`, `from`) keeps the id. Editing the fact's text, or its `at:` date, makes a new fact with a new id.
- An explicit `id:` in the comment always wins.
- Ids are unique within a file. A repeated id (same text and date, or an `id:` written on more than one line) gets the first of `-2`, `-3`, ... that no other line in the file uses. The suffix goes on the base id, with any suffix it already has dropped, so a repeated `L6c1d2885-2` becomes `L6c1d2885-3`, never `L6c1d2885-2-2`.
- The retrieval id used by the benchmark and by markscheme is `<path>#<line id>`, for example `areas/snoozly.md#L6c1d2885`. A hit on a file as a whole, rather than on a line, is `<path>#file`.

### The temporal rule

A line is current on a date D when both of these hold:

1. Its start is on or before D. The start is `from:` if present, else `at:`; a line with neither is current from the beginning of time.
2. It has no `until:`, or its `until:` is after D.

The comparison is plain string comparison of ISO dates. No model is involved. By default D is today (UTC); `memory_search` and `memory_read` accept `as_of` to ask about another day. A line marked `superseded_by:` but with no `until:` (written by hand, say) is treated as ended on every date, by both search and `memory_read`, so a half-finished edit does not leave two current values. `memory_supersede` always writes `until:`, so asking about a date before the change still finds the old value.

### Compatibility promise

- Every v1 file parses as before. Two behaviours differ: v2 treats `at:` as the day a line became true, so a v1 line dated after today is left out of search until then, and a v1 comment that already holds a v2 field name (`key:`, `id:`, `from:`, `until:`, `supersedes:` or `superseded_by:`) is now read as metadata (see [upgrade-v2.md](upgrade-v2.md)). A line with only `by:` and `at:` is written back byte for byte as v1 wrote it, and a file with no v2 fields is never rewritten by the server just because it was read.
- Nothing about v2 is required. A line without `key:` is simply never part of a conflict check, and a line without `from:` or `until:` is current from its `at:` date onwards.
- v2 adds fields to the comment only. The file layout, the frontmatter, the provenance tags and the limits above are unchanged, and the files remain plain Markdown that you can read and edit by hand.
- If you move back to a v1 server, its parser reads `by:` and `at:` and ignores the other fields (checked on 9 December 2026 by running the v1 `parseMemoryFile` from commit 101ae9b over the worked example above: text, tag, `by` and `at` come out correctly). Its search then ranks superseded lines like any other, which is the only visible difference. See [upgrade-v2.md](upgrade-v2.md#rollback).

## Documents

A document is long text an agent wants every other agent to be able to read: a Google Doc export, text extracted from a PDF, a call transcript, a web page. It is plain Markdown, exempt from the one-fact-per-line format. The agent does the extraction; the server checks the text, stores it and indexes it for search.

`memory_save_document` takes `title`, `description`, `source_url`, `source_type` (`gdoc`, `pdf`, `transcript`, `web` or `other`) and `text`, with an optional `slug` (default: from the title) and `project`. Text that fits in 64 KB with its frontmatter is stored in `index.md`:

```markdown
---
name: thornley-round-2-prep
description: Prep notes for the Thornley round 2 interview
title: Thornley round 2 prep
source_url: https://docs.google.com/document/d/abc123/edit
source_type: gdoc
captured_at: 2026-12-13T10:00:00.000Z
updated: 2026-12-13
saved_by: claude-work
parts: 0
bytes: 84
sha256: 9337c0678685ed997c0c888a7abead81d19d2cae4d56f0865ac8e0d8d4b4d3e8
snapshot: 20261213100000-9337c0678685
---
# Thornley round 2

Ask about the procurement workflow.
Bring the pricing teardown.
```

Longer text is split into `part-001.md`, `part-002.md` and so on, each under 64 KB, and `index.md` lists them (`parts: 3`). Parts split at line breaks. A single line longer than a part is cut between characters and the part gets `continues: true`, so joining the parts gives back exactly the text that was saved. Each part's frontmatter names its document, its number, the part count and the `snapshot` id.

Rules:

- **Line breaks.** CRLF, lone CR, form feeds (PDF page breaks), NEL, vertical tab and the Unicode line and paragraph separators become `\n`. `source_url` must not hold a user name and password. Other control characters are refused with `INVALID_FORMAT` and the line they are on.
- **Size.** At most 1,000,000 bytes of text (about 16 parts). Saving 1 MB took about 205 ms of CPU in Node, over the Workers free plan's 10 ms (see the README's Limits); 1 MB wrapped at a page width takes about 100 ms more, for the health check across line breaks; split long sources into several documents.
- **Re-saving.** Saving again with the same `source_url` (in the same scope, root or project) replaces the snapshot in place: new versions of the files, parts it no longer needs deleted, and the old text kept in Git history. It is left alone, and reported as unchanged, only when the text, title, description and type are the same and the stored copy is whole (every part from the index's snapshot, no leftovers). A different source gets its own slug (`-2`, `-3`, ...).
- **One commit.** On GitHub a save is one `createCommitOnBranch` commit holding every part, `index.md` and the removals, made only if the branch has not moved since the server read it: it cannot be left half-written. If the branch moved (another agent wrote something), the server reads again and retries, up to three times, then answers `VERSION_CONFLICT`. The filesystem store checks the same way, puts the files back if a write fails, and makes one git commit; only a crash part-way leaves the directory mixed, until the next save. A store without multi-file commits gets one commit per file, parts first and `index.md` last. Every file of a save carries the same `snapshot`, so in either case `memory_read_document` refuses (`VERSION_CONFLICT`) a part whose snapshot differs from its index, search skips such parts, and the next save of the same document repairs it.
- **Saving in pieces.** An agent has to write the whole `text` into the tool call, and a long transcript can be more than its model can write at once. So it saves the first piece as usual, then sends each next piece as `text` with the same `source_url` and `append_to_version` set to the version the last call returned. The piece goes on the end, on a new line, in one commit, and the document is stored exactly as if it had been saved whole. The version makes it safe to retry: a piece whose first call did land answers `VERSION_CONFLICT` with the current version instead of being added twice. Pieces are joined at line breaks only, so cut there. Total size, privacy filter and paging are the same.
- **Search index.** The vector index (hybrid search) is told about the first 4 files of a save at once; on the Worker each update costs about 10 calls to Cloudflare's services, so the self-filling index adds the rest after a later search or at night (locally, `reindex` or the next start does). Lexical search sees every part immediately.
- **Live Google Docs** are not synced. The document is a snapshot; save it again after the Doc changes.

`memory_search` finds documents with memory, as passages of up to 1,000 characters, and returns at most 3 hits from any one document (or stored file), so a long transcript cannot push facts out of the results; pass `type` to search only one kind. `memory_read_document` returns up to 40,000 characters of one part at a time, with the source and capture time, and a `next` cursor (`part`, `offset`, and `join`: what goes between this page and the next to rebuild the text exactly, a line break between parts unless the part ended in the middle of a line). Pass a search hit's `path` and `line` to start at that hit. `memory_delete_document` deletes the parts and `index.md` in one commit (one commit per file, parts first, on a store without multi-file commits), given the index's version; an unrelated write at the same moment is retried, not reported.

## Files

A stored file is the actual bytes of a PDF, an image or an Office document, up to 25 MB, kept in a private Cloudflare R2 bucket. Git holds only its metadata, `files/<slug>.md`:

```markdown
---
name: board-deck
description: Board deck for the December meeting
title: Board deck.pdf
filename: Board deck.pdf
mime_type: application/pdf
size: 18
sha256: 527a1b04958736151d2dbdd2fd55f1d1236c12edd3bc42226cde6e2e69c738bc
r2_key: files/board-deck/33ecdd157f8b91dfc86ff2e90351c162
captured_at: 2026-12-13T10:00:00.000Z
updated: 2026-12-13
saved_by: claude-work
privacy_scan: extracted_text
---
Board deck. Revenue grew in the pilot.
```

(Both examples are real output from the tools, run against the in-memory store with synthetic input.)

The body is the text the agent extracted, if any (PDF text, a .docx's text, a description of an image), up to about 60 KB; longer text belongs in a document. Accepted types: PDF, PNG, JPEG, GIF, WebP, HEIC/HEIF, .docx, .xlsx, .pptx, .doc, plain text, CSV and Markdown. Types a browser would run (HTML, SVG, JavaScript) are refused.

Agents cannot pass megabytes of base64 through a tool call, so the bytes travel over HTTP:

1. `memory_request_upload` (file name, MIME type, exact size, SHA-256; the name is privacy-checked) returns an upload URL valid for 15 minutes and a ready `curl` command.
2. The agent PUTs the bytes. The URL accepts one upload of exactly that size and type; the Worker refuses bytes whose SHA-256 differs before storing anything, and R2 checks the hash again as it stores them; a used URL cannot overwrite them, and a deleted file's URL cannot store it again.
3. `memory_complete_upload` (the `upload_id`, a description, optional `extracted_text` and `source`) checks the stored size and SHA-256 again, deletes the bytes if either differs, runs the privacy filter over the metadata and extracted text, and commits `files/<slug>.md`. It accepts the upload id until an hour after the URL expired, so a refused description can be fixed without uploading again.

`memory_get_file` returns the metadata, the extracted text (30,000 characters at a time; pass `offset` for the rest) and a download URL valid for 10 minutes, as a `curl` command and as a link any browser opens. Only the last part of an uploaded file's name is kept, never a path. The download name takes its extension from the MIME type, whatever the uploaded name said. `memory_delete_file` needs the metadata version; it deletes the metadata first, then the bytes, and says so if the bytes could not be removed. It leaves an empty marker (`<key>.deleted`) beside the deleted key, so the upload URL that stored the file cannot store it again while it is still valid. `r2_key` must have the shape of a key the server makes (`files/<slug>/` and 32 hex characters, in the file's own project) and no other metadata file may name it; a hand-edited metadata file that points at another file's bytes is refused. If two uploads of the same file name finish one after the other, the second goes to the next free slug (`scan-2`), unless a slug was asked for. `memory_clean_up_files` (only when the user asks; a dry run by default) removes bytes no metadata names and old deletion markers, once they are over two hours old, past any upload still being completed. It counts a key as in use when it appears anywhere in the memory, even in a metadata file that no longer parses; it ignores objects whose keys the server did not make; it refuses to remove anything when the memory names no stored file at all (what a wrong `MEMORY_REPO` looks like); and it returns a `cursor` when there are more keys than one call reads. Give each deployment its own bucket: another deployment's files look unused to this one.

`privacy_scan` is `extracted_text` when the filter checked extracted text, and `none` when there was none to check. The server cannot read inside images, scans or binary formats, so a file's bytes are never scanned: the tool results say so, and `memory_list` marks `none` files as "not privacy-scanned".

## Staleness

A line's age comes from its `at:` date (the file's `updated` as a fallback). Documents and stored files have no review window: they are snapshots with a capture date. Default review windows: profile 365 days, preferences 180, areas 90, people 365, topics 180, projects 180. `review_after` overrides this per file. `memory_list` with `stale_only=true` lists files past review, and `memory_search` marks stale lines.

## Versions and concurrency

- The version token is the Git blob SHA. `memory_read` returns it.
- `memory_write` (overwrite), `memory_str_replace` and `memory_delete` need the version and fail with `VERSION_CONFLICT` (current version included) if the file changed. Creating a file fails with `ALREADY_EXISTS` if it exists.
- `memory_append` needs no version. Appending commutes, so on a conflict the server re-reads and retries up to 3 times.
- A file that is in the repository but whose text cannot be read (a symbolic link, a submodule, a binary file, text that is not valid UTF-8, or one GitHub sent without its text) is never taken for missing. Every tool that would edit, replace, delete or create that path refuses with `UPSTREAM_ERROR` and names the file and the reason. `memory_search`, `memory_list`, `memory_brief` and `memory_save_session` work with the rest and name such files in `warning`. A text that does not match its hash is first read once more on its own, for at most 10 files each time the memory is read. An answer from GitHub with a folder or the file list missing is an error, not an empty memory.
- One commit per write. Message `memory: <tool> <path>` with trailers `Memory-Client`, `Memory-User` and `Memory-Tool`.

## Error codes

`INVALID_PATH`, `NOT_FOUND`, `ALREADY_EXISTS`, `VERSION_CONFLICT`, `PRIVACY_REFUSED`, `INVALID_FORMAT`, `TOO_LARGE`, `NOT_UNIQUE`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `FORBIDDEN`, `NOT_CONFIGURED` (the file tools on a server with no R2 bucket or signing key). Each comes with a message and a hint.

## Privacy filter

The filter catches common forms of such data. It is a safety net, not a guarantee: it does not understand sentences, and another wording of the same secret can pass. So agents must not send such data in the first place, and the tool texts and the server's instructions say so. The lists below give the known gaps; there will be others.

Every write, append and import is checked, and refused with `PRIVACY_REFUSED` naming the category and a redacted snippet. Documents get the same filter, before anything is written: the whole text (so a refusal names lines of the text that was sent), then the title, description, `source_url`, slug and project one by one (a refusal names the field). In document text and extracted text the zero-width joiner inside emoji sequences, the zero-width non-joiner and the left-to-right and right-to-left marks are allowed, because ordinary writing uses them, and each line is checked a second time with those characters and soft hyphens taken out, so they cannot hide a value; other invisible characters and bidirectional overrides are still refused. A stored file's file name, slug and project (when the upload URL is made), title, description, source and extracted text are checked the same way; its bytes are not (see Files above). The values the server writes itself (`sha256`, `snapshot`, `r2_key`) are not scanned: they are hex, and about 1 in 2,000 SHA-256 values holds a digit run that the card-number check would flag.

Text extracted from a PDF is wrapped at the page width, so for documents and extracted text each pair of neighbouring lines is also joined and checked for known token formats, card numbers, bank details, National Insurance and NHS numbers, override phrases and, where the second line starts in lower case and carries on the first one's sentence, personal health details. Not caught: a number split over two lines that hold only digits (tables of numbers would match by chance), a password or passport number on the line after its label, a health sentence whose second line starts with a capital, and any value spread over three lines, encoded or spelt out.

1. Secrets: private key blocks, common cloud and API token formats, JWTs, `password=` and `token=` assignments, long high-entropy strings, and a password, passcode, PIN, or a login, access, door, gate, alarm, entrance, keypad, key safe, lockbox or safe code given with its value in a sentence ("password is ...", "changed the password to ...", "PIN 4821", "... is my password", "the code for the front door is ..."). The value must look like one: 4 to 12 digits (also with the # or * that ends a door code), letters with digits or signs, or one word in quotes. A PIN is only ever a number, so "reset pin is GPIO4" passes. A discount, promo, voucher or coupon code is not one of these words and passes; an "access code for customers" is refused like any access code, also when it is meant to be handed out, so call it a discount code. Sentences that only talk about passwords pass. Not caught, because they cannot be told from prose: a plain word ("the password is sunflower"), a password set off by commas or without a word for it, one on the line after its label, and a six-digit "PIN code", which in India is a postal code. Also not caught: "the code for the building is 1042", which can be a property number, a code without the word code ("the alarm is 4821", "to open the gate, enter 4821"), a safe's combination ("12-34-56"), a login given as name and password without either word, and a recovery phrase. A default or example value is refused like a real one.
2. Payment card numbers (13 to 19 digits passing the Luhn check), and a card's security code after CVV, CVC or CVN ("CVV is ...", "CVV: ...", or "CVV ..." with the word card near it, since "CVC 2024" can be a conference). Not caught: an expiry date, or the security code under another name or without any of these.
3. Bank and government ids: IBANs, UK sort code with account number, an eight-digit account number that is said to be one ("account number is ..."), National Insurance and NHS numbers, labelled passport numbers. Not caught: a sort code on its own, an account number of another length or in other words, driving licence numbers and most ids of other countries.
4. Personal health records about an identifiable person, and in `people/` also health words without a name next to them. Product-level facts are allowed. Not caught: many everyday sentences, such as "has a peanut allergy", "had a heart attack in 2024" or "blood pressure is 140/90", also in `people/`.
5. Injection hygiene: invisible and bidirectional control characters, `<script>`, fake role tags, and classic override phrases.

Contact details are allowed, because the repo is private. The Grok brief leaves them out unless you pass `--include-contact`.

## Compatibility with Claude exports

The importer accepts a Claude memory export as it is: the same frontmatter keys, lines with or without a leading `- `, `[[wikilinks]]`, `## History` sections and `project-<slug>/` folders (mapped to `projects/<slug>/`).
