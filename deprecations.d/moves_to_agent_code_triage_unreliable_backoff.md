---
surface: exit-code
name: triage_unreliable_backoff
replacement: nothing; the notes-from-conversations step it reports on goes too
owner: GBrain maintainers
remove_after: 2027-01-12
---
The step that returns `triage_unreliable_backoff` goes away, and the code with it. A script that checks for it can drop the check then. See docs/guides/facts-from-your-agent.md.
