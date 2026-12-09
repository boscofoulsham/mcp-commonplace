---
name: infrastructure
description: "Tech stack, hosting region, analytics vendor, reliability and engineering practices. Read for infra, hosting, data or tooling questions."
aliases: ["infra", "infrastructure", "tech stack", "hosting", "backend", "devops", "engineering"]
sources: [claude-code, claude-work]
updated: 2026-08-30
review_after: 2026-11-30
---
## Stack

- [stated] The stack is Expo and React Native on the client, Supabase Postgres for data and Cloudflare Workers for the edge API. <!-- by:claude-code at:2025-03-04 -->
- [stated] Releases ship through EAS Build with GitHub Actions running tests on every pull request. <!-- by:claude-code at:2025-03-04 -->
- [stated] Priya Natarajan owns infrastructure and the on-call rota alternates weekly between her and Tom Reyes. <!-- by:claude-work at:2025-05-20 -->

## Region and vendors

- [stated] The Supabase project is hosted in us-east-1. <!-- by:claude-code at:2025-03-04 key:infra.hosting-region from:2025-03-04 until:2026-04-27 superseded_by:L75caaae9 -->
- [stated] The Supabase project was migrated to eu-west-2 in London on 27 April 2026 after the data protection impact assessment. <!-- by:claude-code at:2026-04-27 key:infra.hosting-region from:2026-04-27 supersedes:L87fa53db -->
- [stated] Product analytics run on Pulseboard. <!-- by:claude-code at:2025-05-20 key:infra.analytics-vendor from:2025-05-20 until:2026-06-08 superseded_by:L7092fe6b -->
- [stated] Product analytics moved to Tallyfox on 8 June 2026 because Pulseboard pricing doubled at 100,000 monthly users. <!-- by:claude-code at:2026-06-08 key:infra.analytics-vendor from:2026-06-08 supersedes:L1f7eb1a5 -->
- [stated] Subscriptions and entitlements are handled by RevenueCat and the only payment processors are Apple and Google. <!-- by:claude-work at:2025-08-18 -->

## Reliability

- [observed] Uptime for the API was 99.94 percent in the second quarter of 2026. <!-- by:claude-code at:2026-07-03 -->
- [observed] On 19 May 2026 push notifications were down for three hours because the Apple push certificate had expired. <!-- by:claude-code at:2026-05-20 -->
- [stated] Certificate expiry dates now sit in the shared calendar with a 30 day warning. <!-- by:claude-code at:2026-05-21 -->
- [stated] Supabase point in time recovery keeps seven days of backups. <!-- by:claude-code at:2025-09-08 -->
- [observed] The monthly infrastructure bill is about £6,900. <!-- by:claude-code at:2026-08-30 -->
