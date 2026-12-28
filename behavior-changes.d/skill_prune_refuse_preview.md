---
kind: fix
---
The local prune_skill_revisions operation now refuses dry_run requests instead of deleting eligible skill revisions. Use get_skill_retention to inspect eligibility without changing history.
