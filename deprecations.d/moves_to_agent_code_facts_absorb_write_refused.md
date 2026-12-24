---
surface: exit-code
name: facts_absorb_write_refused
replacement: nothing; the background fact queue it reports on goes too
owner: GBrain maintainers
remove_after: 2027-01-12
---
The step that returns `facts_absorb_write_refused` goes away, and the code with it. A script that checks for it can drop the check then. See docs/guides/facts-from-your-agent.md.
