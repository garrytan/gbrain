---
important: data-loss
---
<!-- behavior-change: beliefs_replay_purges_from_url_env_12953 -->
**Fix Postgres purge replay from a pre-restore database URL so erased pages stay erased after point-in-time recovery.**

### Fixed
- Opened an isolated single-connection Postgres pool in `gbrain beliefs replay-purges --from-url-env` so reading tombstones from the pre-restore database no longer joins the restored database's module singleton, closed that auxiliary pool on both success and failure, and rejected `--from-url-env` URLs (including aliased URLs) that resolve to the active restored target database itself with a redacted error. Reported by @oakleaf.
- Made Postgres module-singleton `db.connect()` fail closed with a redacted `database_url_mismatch` error whenever a caller explicitly passes a different `database_url` than the active or in-flight singleton, and deferred saving `_savedConfig` in `PostgresEngine.connect()` until connection succeeds so silent wrong-database reads cannot recur. Embedders opening multiple Postgres databases concurrently in one process must pass `poolSize` to `PostgresEngine.connect()` for an isolated pool.
- Added safe operator recovery and verification instructions in `docs/guides/troubleshooting.md#beliefs-replay-purges-from-url-env` for Postgres point-in-time restores previously run on versions before the first fixed release (including `v0.60.875.0` and earlier).
