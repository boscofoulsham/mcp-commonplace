---
name: latch-testing
description: How to test and release Latch; read before writing code or shipping.
aliases: [Latch tests,  release checklist]
sources: [claude-code, cursor]
updated: 2026-11-26
---
- [stated] Run the tests with npm test. <!-- by:claude-code at:2026-02-15 -->
- [stated] Browser tests need the seed data loaded first. <!-- by:claude-code at:2026-02-15 -->
- [stated] The test command is now "just verify", which runs types, unit and browser tests together. <!-- by:claude-code at:2026-07-08 -->
- [stated] A fix is not done until there is a test that failed before it. <!-- by:claude-code at:2026-07-08 -->
- [stated] After each release, borrow and return the test tool called "Wobbly Ladder" on a desk tablet. <!-- by:claude-code at:2026-08-11 -->
- [stated] Rolling back means turning the switch off first and only then redeploying the previous version. <!-- by:claude-code at:2026-08-11 -->
- [observed] The browser suite is flaky on the calendar page about one run in fifteen. <!-- by:claude-code at:2026-09-25 -->
- [stated] Someone watches the error page for one hour after a release; that is Jory, or Ines if he is away. <!-- by:claude-code at:2026-10-27 -->
- [inferred] Tests for the payment page still mention Paylark in their names. <!-- by:cursor at:2026-11-26 -->
