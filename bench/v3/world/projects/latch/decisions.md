---
name: latch-decisions
description: Dated technical decisions for Latch; read before changing how it works.
aliases: [Latch ADRs]
sources: [claude-code, cursor]
updated: 2026-11-26
---
- [stated] Use plain SQL files, no ORM, because Jory has to be able to hand it over. <!-- by:claude-code at:2026-02-04 -->
- [stated] Sign-in lasts 30 days. <!-- by:claude-code at:2026-02-04 until:2026-06-10 superseded_by:L5dbbd391 -->
- [stated] Sign-in lasts 14 days on phones and 12 hours on the desk tablets. <!-- by:claude-code at:2026-06-10 supersedes:L4f3cff57 -->
- [stated] Send reminders by text message 48 hours before a tool is due. <!-- by:claude-code at:2026-03-18 -->
- [stated] Releases go out on Tuesday evenings after 20:00. <!-- by:claude-code at:2026-04-07 -->
- [stated] Every new feature sits behind a switch that the desk can turn off without a developer. <!-- by:claude-code at:2026-05-29 -->
- [stated] Production moved to Fennel Cloud last night; Brightrack is cancelled. <!-- by:claude-code at:2026-07-02 -->
- [stated] A reserved tool is held until closing time that day and then offered to the next person. <!-- by:claude-code at:2026-08-11 -->
- [stated] Releases are cut from a branch named release/x.y, never straight from main. <!-- by:claude-code at:2026-09-03 -->
- [stated] Deploy on Wednesdays at 07:00 from now on, while the desk is shut and Jory is at his computer. <!-- by:claude-code at:2026-10-15 -->
- [stated] Checkout switched from Paylark to Tillstone on 20 October. <!-- by:claude-code at:2026-10-22 -->
- [stated] Reminders are now emails sent 24 hours ahead; the texting contract ended in October. <!-- by:claude-code at:2026-11-04 -->
- [stated] Waiting lists are first come, first served, with no priority for staff or volunteers. <!-- by:claude-code at:2026-11-04 -->
- [stated] A person can wait for at most three tools at once. <!-- by:claude-code at:2026-11-18 -->
- [stated] The next person in line has 12 waking hours, 08:00 to 20:00, to claim before it moves on. <!-- by:claude-code at:2026-11-18 -->
- [inferred] The desk screen should not show why someone was skipped in the line. <!-- by:cursor at:2026-11-26 -->
