---
kind: fix
---
For remote connections, extract_facts now compares a new fact only with facts the connection can recall, so a member's own fact is saved; a private fact that a member repeats is saved again each time. With GBRAIN_ENFORCED_MEMBER set, every command that names a source uses the same source rules as reads and answers target_not_readable for any other source. Local owner commands work as before.
