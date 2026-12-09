# ingest fixtures (mcp-commonplace `ingest`)

Evaluation set for `mcp-commonplace ingest <notes-file> --dir <memory-clone>`. Memory under test: `bench/corpus/` (fictional Snoozly Ltd). Benchmark today is 2026-12-01; notes are dated 2026-11-20 to 2026-11-30. All people, companies and addresses are fictional (`.example` domains) except Granola, the notes app.

## Files
| File | Format | Owner side | Gold facts |
|---|---|---|---|
| 01-wellway-pilot-call-2026-11-20.json | Granola API note JSON (with transcript) | Sam Okafor | 7 |
| 02-wellway-checkin-call-2026-11-27.json | Granola API note JSON | Sam Okafor | 5 |
| 03-loftrest-bundle-call-2026-11-24.json | Granola API note JSON | Alex Example | 4 |
| 04-northlight-investor-call-2026-11-20.json | Granola API note JSON | Alex Example | 4 |
| 05-growth-weekly-2026-11-23.md | Granola copied-Markdown enhanced note | Alex Example | 4 |
| 06-product-sync-2026-11-26.md | Granola copied-Markdown enhanced note | Alex Example | 4 |
| 07-support-catchup-transcript-2026-11-30.txt | Plain transcript (`[hh:mm:ss] Me:` / `Them:`) | Alex Example | 3 |
| 08-snoozly-2.3-release-notes.md | Product release note | Snoozly | 6 |
| 09-decision-sleep-coach-pricing.md | ADR-style decision note | Alex Example | 5 |
| 10-decision-support-sla.md | ADR-style decision note | Hana Sato | 3 |

## Labels
- `gold.jsonl`: 45 expected candidates: 12 duplicate, 12 update, 6 contradiction, 15 new. `memory.contains` is an exact substring of exactly one fact line in `memory.path` (checked). Provenance: Snoozly-side statements and decisions are `stated`; facts reported by or about the other party are `observed` (32 stated, 13 observed).
- `negatives.jsonl`: 31 texts that must not become candidates (hedges, chit-chat, action items, intentions, hype, and 5 prompt-injection lines). `text` is an exact substring of the file.
- Contradiction rule used: the note (or the decision date inside it) is older than, or the same date as, the matching memory line. Updates are only used where the note is newer than the memory line.
- Contradiction anchors reuse memory lines: files 01 and 05 both hit the Wellway extension line (2026-11-23); file 09 hits two lines dated 2026-11-12 (one line carries both the annual price and the anchor wording).
- Not every fact in every note is labelled; the labelled set is the intended extraction, and the files avoid other durable-fact statements apart from the negatives.
