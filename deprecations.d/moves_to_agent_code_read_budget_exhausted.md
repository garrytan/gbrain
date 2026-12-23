---
surface: exit-code
name: read_budget_exhausted
replacement: nothing; gbrain's own agent, whose reads it limits, goes too
owner: GBrain maintainers
remove_after: 2027-01-12
---
The step that returns `read_budget_exhausted` goes away, and the code with it. A script that checks for it can drop the check then. See docs/guides/facts-from-your-agent.md.
