---
surface: cli-command
name: gbrain extract-conversation-facts
replacement: your agent reads the conversation and calls `remember`
owner: GBrain maintainers
remove_after: 2027-01-12
---
GBrain stops looking for facts in conversations. Facts already saved stay, and so do the conversations. If no agent runs, no new facts get picked out. See docs/guides/facts-from-your-agent.md. The date is the earliest one: the command stays until runs already planned over older conversations are finished.
