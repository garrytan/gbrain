---
important: regression
---
<!-- public-surface: no-behavior-change: additive env.gbrain_direct_database_url diagnostic field in engine status --json (#13130) -->
**Fix v357 foreign tasks-table upgrade failure, mismatched GBRAIN_DIRECT_DATABASE_URL write splits, and stripped Claude Code slash-command args.**

### Fixed
- Register migration v357 continuity-ledger tables (`tasks`, `task_corrections`, `action_intents`) in `src/core/owned-table-shapes.ts` and probe them in `gbrain doctor` `schema_version` when the schema is behind so upgrades and fresh installs fail cleanly with `foreign_table` naming the conflicting table, column, and `SET SCHEMA` remediation instead of rolling back into a `migrations_pending` write block (#13148).
- Verify that `GBRAIN_DIRECT_DATABASE_URL` reaches the same Postgres database as `database_url` via a transaction-scoped advisory-lock cross-check before opening the direct pool, refusing with `direct_database_mismatch` across `init`, `serve`, `/health?deep=1`, `doctor`, and `engine status --probe`, and warn in `config set database_url` when `GBRAIN_DIRECT_DATABASE_URL` in the environment, `~/.gbrain/env`, or `~/.gbrain/.env` points elsewhere (#13130).
- Align Postgres-to-Postgres cutover guidance across `docs/guides/move-to-postgres.md`, `docs/ENGINES.md`, `docs/guides/memory-boundaries.md`, and `docs/embedding-migrations.md` so quiesced server moves, `GBRAIN_DIRECT_DATABASE_URL` cleanup, and pre-retirement verification are documented in one place (#13129).
- Preserve non-empty `<command-args>` text in the default-ON agent noise scrubber (bumping `AGENT_NOISE_SCRUBBER_RULES_VERSION` to 2 so v1-skipped archived conversation windows reopen automatically) and in `write-promise-signals` while keeping empty `/clear` commands stripped and Stop-hook ambient writeback slash-command exclusions intact (#13131).
