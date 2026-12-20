**Dynamic per-connection Postgres password rotation and honest write-aware deep health readiness.**

### Added
- Opt-in per-connection Postgres password provider across all Postgres pool sites (`GBRAIN_DATABASE_PASSWORD_FILE`, `GBRAIN_DATABASE_PASSWORD_COMMAND` executed with `shell: false`, file-plane `database_password_file` / `database_password_command`, and `EngineSettings.database.password` for `openEngine`), preserving static `database_url` and `PGPASSWORD` configurations unchanged.

### Fixed
- Prevented Postgres write-availability lockouts after short-lived IAM token expiry or secret rotation without container replacement or process restart, failing closed on refresh errors (`POSTGRES_PASSWORD_REFRESH_FAILED`) with zero credential logging.
- Updated `/health?deep=1` on Postgres to verify fresh-connection authentication, `BEGIN READ WRITE` transaction writability, and rolled-back zero-mutation application write availability (bounded by single-flight deduplication, cooldown caching, and deterministic teardown), returning `503` when surviving pooled reads mask expired credentials or revoked write privileges.

Fixes #12932
