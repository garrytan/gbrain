---
surface: exit-code
name: pattern_claims_pending
replacement: nothing; the patterns step it reports on goes too
owner: GBrain maintainers
remove_after: 2027-01-12
---
The step that returns `pattern_claims_pending` goes away, and the code with it. A script that checks for it can drop the check then. See docs/guides/facts-from-your-agent.md.
