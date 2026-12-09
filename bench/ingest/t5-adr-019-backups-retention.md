# ADR-019: Backup window and data retention housekeeping

Status: Accepted
Date: 27 November 2026
Author: Priya Natarajan
Reviewers: Tom Reyes, Nadia Hussein

## Context
The restore test in October showed seven days is tight for a slow-burn data bug. Costs are also creeping up.

## Decision
1. Supabase point in time recovery will keep 14 days of backups from 7 December 2026.
2. Cloudflare Worker logs are kept for 14 days. This is unrelated to the database setting and does not change.
3. Tallyfox event data is kept for 24 months, then aggregated.
4. Sleep diary entries stay at 12 months after the last login, no change.
5. Nadia runs a restore drill every quarter.
6. On-call allowance rises to 175 pounds a week from 1 January 2027.

## Consequences
- The monthly infrastructure bill is now about £7,800 and the extra backup window adds a little more.
- Only Priya, Tom and Nadia have production access, so only they can run the drill.

## Rejected
- 30 days of backups, rejected on cost.
- Moving to a second region, parked for the new year.
