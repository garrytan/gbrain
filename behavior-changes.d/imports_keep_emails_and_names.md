---
kind: fix
---
`gbrain transcripts ingest`, `gbrain import --calls` and the conversation archive save email addresses and names as they were said. Passwords, keys and the patterns in your own `harvest-private-patterns.txt` are still replaced. To keep masking email addresses, add a pattern for them to that file. The check for published skills is unchanged.
