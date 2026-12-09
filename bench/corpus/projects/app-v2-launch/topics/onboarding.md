---
name: app-v2-onboarding
description: "The v2 onboarding redesign: what changed, test results and decisions. Read for onboarding, permission prompt or sign-up flow questions."
aliases: ["onboarding", "v2 onboarding", "notification permission"]
sources: [claude-work, claude-code]
updated: 2026-09-02
review_after: 2027-03-02
---
- [observed] Roughly 44 percent of beta testers dropped out at the notification permission prompt in the old flow. <!-- by:claude-code at:2025-10-21 -->
- [stated] The new flow asks for notification permission only after the first wind-down is completed. <!-- by:claude-work at:2026-07-14 -->
- [stated] Alex Example and Lena Fischer decided to delay account creation until after the first session. <!-- by:claude-work at:2026-07-14 -->
- [observed] In the A/B test the late permission prompt lifted permission opt-in from 52 to 71 percent. <!-- by:claude-code at:2026-09-02 -->
- [inferred] Delaying sign-up probably costs some email capture, which Sam Okafor should offset with the newsletter prompt. <!-- by:claude-code at:2026-09-02 -->
- [stated] Onboarding copy was rewritten by Lena Fischer to say sleep routine instead of sleep tracking. <!-- by:claude-code at:2026-09-02 -->
