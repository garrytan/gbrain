**Reviewing tasks with `daily-task-manager` now stays strictly read-only when `ops/tasks` does not exist yet.**

### Fixed
- Separated read-only loading and task review from first-run initialization in `daily-task-manager` so reviewing tasks or sending an invalid add never creates `ops/tasks` or copies legacy `ops/tasks.md`.
- Gated first-run initialization on a validated and authorized add, writing `ops/tasks` once while preserving legacy content, privacy frontmatter, and exact `source_id` across inlining GBrain skill loaders without changing calibrated routing prefixes.
