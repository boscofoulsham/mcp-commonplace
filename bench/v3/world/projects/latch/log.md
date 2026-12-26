---
name: latch-log
description: Running log of work on Latch; long, search it rather than reading it.
aliases: [Latch log]
sources: [claude-code]
updated: 2026-12-16
---
- [observed] Imported the old spreadsheet catalogue, 1,874 rows, 31 rejected for missing photos. <!-- by:claude-code at:2026-01-28 -->
- [observed] Added barcode lookup; works with the cheap scanner from the junk drawer. <!-- by:claude-code at:2026-02-10 -->
- [observed] Fixed the bug where returned drills still showed as out. <!-- by:claude-code at:2026-02-26 -->
- [stated] Renamed the app from Borrowbase to Latch everywhere except the database name. <!-- by:claude-code at:2026-03-09 -->
- [observed] Reminder job sent duplicates on the 20th because two workers were running. <!-- by:claude-code at:2026-03-21 -->
- [observed] Paylark webhook retries caused one member to be charged twice; refunded the same day. <!-- by:claude-code at:2026-04-07 -->
- [observed] Moved images to object storage, page weight fell from 4.1 MB to 900 KB. <!-- by:claude-code at:2026-04-24 -->
- [observed] Database backup job was silently failing since 2 May; now alerts in #leaks. <!-- by:claude-code at:2026-05-12 -->
- [observed] Friday migration locked the bookings table for 40 minutes, then the rollback failed. <!-- by:claude-code at:2026-05-22 -->
- [observed] First version of waiting lists behind a switch, off for everyone. <!-- by:claude-code at:2026-06-05 -->
- [observed] Staging rebuilt from the seed script, takes about six minutes. <!-- by:claude-code at:2026-06-19 -->
- [observed] Cutover to Fennel Cloud finished at 01:20, no lost bookings. <!-- by:claude-code at:2026-07-02 -->
- [observed] Desk volunteers asked for bigger buttons and fewer colours. <!-- by:claude-code at:2026-07-18 -->
- [observed] Late reminders after the time zone bug; 212 people affected. <!-- by:claude-code at:2026-07-27 -->
- [observed] Search now forgives spelling mistakes; "seccateurs" finds secateurs. <!-- by:claude-code at:2026-08-05 -->
- [observed] Partial returns prototype shown to Ines, who wants accessories listed separately. <!-- by:claude-code at:2026-08-19 -->
- [observed] Quillpost export broke the sign-up form for two hours. <!-- by:claude-code at:2026-09-02 -->
- [observed] Double bookings traced to two desk tablets saving at the same moment; a unique constraint on tool and date range fixes it, not a retry. <!-- by:claude-code at:2026-09-16 -->
- [observed] Rolled out the constraint; no double bookings in the ten days after. <!-- by:claude-code at:2026-09-30 -->
- [observed] Two accessibility problems left: focus order on the calendar and contrast on the orange button. <!-- by:claude-code at:2026-10-08 -->
- [stated] Jory asked for calmer mornings, so releases moved to Wednesdays. <!-- by:claude-code at:2026-10-15 -->
- [observed] Tillstone live; first 40 payments matched the bank. <!-- by:claude-code at:2026-10-20 -->
- [observed] There are now 31 people on the Kestrel test group, nine of them desk volunteers. <!-- by:claude-code at:2026-10-29 -->
- [observed] Turned off the texting provider and removed its settings. <!-- by:claude-code at:2026-11-04 -->
- [observed] Ghost bookings run at about 9 per cent of reservations. <!-- by:claude-code at:2026-11-12 -->
- [observed] Waiting list claims tested with fake clocks, including the October hour change. <!-- by:claude-code at:2026-11-18 -->
- [observed] Two things still block Kestrel: the calendar keyboard bug and an untested restore on Fennel Cloud. <!-- by:claude-code at:2026-11-25 -->
- [stated] Agreed with Jory to push the Kestrel launch to Wednesday 3 February 2027, after his leave. <!-- by:claude-code at:2026-11-30 -->
- [observed] Load test: 300 people at once is fine, 500 is slow on the search page. <!-- by:claude-code at:2026-12-02 -->
- [observed] Release notes are half written; the desk section is done and the member section is empty. <!-- by:claude-code at:2026-12-09 -->
- [observed] One new double booking reported on 14 December, made on a phone; the member side still writes to the old table, which has no constraint. <!-- by:claude-code at:2026-12-16 -->
- [inferred] Remaining work before launch looks like three to four Jory days. <!-- by:claude-code at:2026-12-16 -->
