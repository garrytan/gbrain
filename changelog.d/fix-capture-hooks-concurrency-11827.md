**Postgres shadow write-capture hooks now lock tables in consistent order and guard concurrent manifest updates with per-attempt tokens.**

### Fixed
- Ordered shadow capture trigger installs, repairs, and removals to lock `page_projection_jobs`, `sources`, `pages`, `links`, `fact_withdrawals`, and `fact_purges` in sequence so concurrent persistence queries and `sources`-before-`pages` readers no longer trigger Postgres deadlocks (`40P01`).
- Used `CREATE OR REPLACE TRIGGER` on PostgreSQL 14 and newer during capture installs and repairs so concurrent readers are not blocked by `ACCESS EXCLUSIVE` locks.
- Added bounded `40P01` deadlock retry with jitter and per-attempt manifest ownership tokens under a cross-process manifest lock so superseded installs, retries, rollbacks, and post-commit updates never overwrite a newer install or removal.
