---
surface: exit-code
name: atom_drain_no_progress
replacement: nothing; the snippet drain it reports on goes too
owner: GBrain maintainers
remove_after: 2027-01-12
---
The step that returns `atom_drain_no_progress` goes away, and the code with it. A script that checks for it can drop the check then. See docs/guides/facts-from-your-agent.md.
