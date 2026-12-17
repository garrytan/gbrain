---
important: data-loss
---
**Enforce a shared fail-closed read-only engine and dry-run operation guard across CLI, core operations, and MCP so preview, dry-run, and read-only calls can never mutate database state, apply startup migrations, or trigger side effects.**

### Fixed
- Added `createReadOnlyEngine` in `src/core/read-only-engine.ts` backed by the engine write-member map and SQL write parser to fail closed on any write, delete, migration, lock, raw driver handle escape, non-read-only SQL statement, or unclassified engine method while forcing `BEGIN TRANSACTION READ ONLY` inside nested transactions.
- Added exhaustive `OP_DRY_RUN_POLICY` and `withDryRunGuard` in `src/core/ops/dry-run.ts` wired into `finalizeOperation` so every mutating operation either runs against a read-only engine with `ctx.dryRun = true` or refuses `dry_run: true` before side effects, closing dry-run mutation leaks across 15 operations and `ctx.dryRun` forwarding gaps in `run_skillopt`, `connector_sync`, and `chronicle_backfill`.
- Added shared CLI read-only/preview/dry-run detection in `src/core/cli-read-only.ts` wired into `engine-connect`, `cli/main`, `cli/commands/embed`, `commands/call`, `commands/sync/perform`, `core/page-state/projections`, `core/persistence/local-client`, `mcp/server`, and read-side telemetry/feedback/retrieval sinks so behind-schema preview and dry-run runs stay `probeOnly` with zero startup migrations, cycle locks, or background writes.
- Added automated throwing-store regression suites across PGLite and PostgreSQL (`test/read-only-nowrite-guard.test.ts` and `test/e2e/read-only-nowrite-guard-postgres.test.ts`) verifying all 100 mutating operations under `dry_run: true`, read-only operations, `remote=true` HTTP callers, and behind-schema CLI preview/dry-run immutability across database, filesystem, and git state.
