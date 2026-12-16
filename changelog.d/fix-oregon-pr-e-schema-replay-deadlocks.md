**PostgreSQL schema checks and upgrades no longer deadlock live readers or stall behind concurrent startups.**

### Fixed
- Replace trigger drop-and-recreate pairs in the base schema with `CREATE OR REPLACE TRIGGER`, guard column additions and RLS enables with catalog checks, and order `sources` triggers ahead of `pages` triggers so schema replay never acquires conflicting `AccessExclusiveLock` locks against concurrent readers.
- Skip redundant schema replay inside the migration advisory lock when the database is already at the latest schema version with a matching schema fingerprint, while keeping explicit repair paths (`apply-migrations --force-schema` and `init --migrate-only`) running a full replay.
- Serialize same-engine schema migration lock callers in-process before reserving direct-pool backends so concurrent startups on small direct pools never starve the lock holder.
- Narrow `hasPendingMigrations()` to treat only a missing `config` table as pending instead of triggering DDL replay on transient read timeouts or pool errors, and avoid redundant replay passes in `upgrade` and direct CLI bridge connects.
- Run `idx_facts_fts` concurrent drops on a reserved direct connection and bound `ALTER INDEX RENAME` swaps with `SET LOCAL lock_timeout` and retry recovery so blocked swaps roll back cleanly without dropping the live index.
- Add bounded SQLSTATE `40P01` deadlock retry strictly for autocommit read-only routing and projection probes outside active transactions.
