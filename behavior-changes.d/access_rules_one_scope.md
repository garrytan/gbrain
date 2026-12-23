---
kind: fix
---
Folder rules (gbrain access rule) and enforced member mode (GBRAIN_ENFORCED_MEMBER) now apply one set of access rules on every path. Folders without a rule read as before. Run gbrain doctor after upgrading: if access_policy_pending names folders that are not in force, run gbrain access resume --source <id>. It never opens a folder.
