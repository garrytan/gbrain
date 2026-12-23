---
kind: fix
---
gbrain bootstrap harness and a normal gbrain setup install now stop, and change nothing, when the record of an earlier install (bootstrap/harness.json) is damaged or incomplete. Run gbrain bootstrap harness --source <id> to write a new record; the damaged file is kept beside it. A repeated run without --source keeps the source an earlier run named.
