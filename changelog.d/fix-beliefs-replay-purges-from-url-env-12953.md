---
important: data-loss
---
**Fix Postgres purge replay from a pre-restore database URL so erased pages stay erased after point-in-time recovery.**

### Fixed
- Opened an isolated single-connection Postgres pool in `gbrain beliefs replay-purges --from-url-env` so reading tombstones from the pre-restore database no longer joins the restored database's module singleton, and closed that auxiliary pool on both success and failure. Reported by @oakleaf.
- Made Postgres module-singleton `db.connect()` fail closed with a redacted `database_url_mismatch` error whenever a caller explicitly passes a different `database_url` than the active or in-flight singleton, and deferred saving `_savedConfig` in `PostgresEngine.connect()` until connection succeeds so silent wrong-database reads cannot recur. Embedders opening multiple Postgres databases concurrently in one process must pass `poolSize` to `PostgresEngine.connect()` for an isolated pool.
