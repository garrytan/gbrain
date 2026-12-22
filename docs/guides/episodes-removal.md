# Source Removal Safeguards for Engineering Episodes

An episode-enrolled source can hold zero pages, zero chunks, and zero facts while still backing an active, disabled, or revoked episode partition. Deleting that source before releasing its enrollment would strand or lose episode evidence, or destroy local checkout files while the database refuses the row delete.

## Why removal is guarded

1. **Physical database backstop (`ON DELETE RESTRICT`):** `episode_enrollments.source_incarnation` references `sources(incarnation) ON DELETE RESTRICT`. Even an older or downgraded binary executing a direct `DELETE FROM sources` fails with SQLSTATE `23503` while an enrollment row exists.
2. **Zero-page guard:** Preview (`assessDestructiveImpact`, `formatImpact`, `removeSource({ dryRun: true })`, and managed dry-run lifecycle) counts active episode enrollments alongside pages and facts. An episode-only source with 0 pages never reads as "safe to remove" and cannot be bypassed with bare flags or `--yes`.
3. **Source cleanup before files:** Every unmanaged, CLI, expired-archive, and managed removal verifies enrollment state and acquires a durable incarnation cleanup claim *before* deleting managed clone directories, committing owned-folder removals, retiring Apple Contacts person facts, or retiring managed page batches. Clone directory `rmSync` runs only after `DELETE FROM sources` commits.
4. **Expired archive sweeps stay non-blocking:** `purgeExpiredSources` (unmanaged and managed) blocks only the enrolled or busy expired source with its structured episode remedy and continues purging other expired sources.

## Operator remedy

Disable retains readable episode history and revoke stops reads/writes, but neither releases the source binding. Only a confirmed scoped episode purge deletes `episode_enrollments`:

1. Preview the scoped purge (read-only; prints a short-lived confirmation token):
   ```sh
   gbrain episodes purge --source <source-id> --project <project> --preview --json
   ```
2. After explicit user approval, confirm with the printed token:
   ```sh
   gbrain episodes purge --source <source-id> --project <project> --confirm <TOKEN> --json
   ```
3. Retry source removal or purge:
   ```sh
   gbrain sources remove <source-id> --confirm-destructive
   ```

## Durable incarnation cleanup claim & race interlock

`episode_source_cleanup_claims` (DDL in `src/core/episodes/removal-schema.ts`) serializes multi-step source cleanup against concurrent `episodes enable`:

- **Total lock order:** Both `claimSourceCleanupInTx` and `assertNoSourceCleanupClaimForEnableInTx` lock `SELECT ... FROM sources WHERE id = $1 FOR UPDATE` as Statement 1 inside a transaction, then run enrollment and claim reads/writes as *separate subsequent statements* so PostgreSQL `READ COMMITTED` always sees a fresh post-lock snapshot.
- **Race order 1 (`enable` first):** `enable` locks `sources`, sees no active claim, inserts `episode_enrollments`, and commits. Concurrent removal unblocks, sees the enrollment in Statement 2, writes no claim, and refuses before touching files or pages.
- **Race order 2 (cleanup first):** Removal locks `sources`, sees no enrollment, upserts `episode_source_cleanup_claims` with a bounded lease (`expires_at`), and commits. Concurrent `enable` unblocks, sees the active claim in Statement 3, and refuses with `episodes_busy` before writing `episode_enrollments` or local policy. When `DELETE FROM sources` commits, `ON DELETE CASCADE` removes the claim atomically.
- **Crash and freeze recovery:** An abandoned claim expires at `expires_at`; the next `enable` reaps expired claims atomically and the next removal reclaims them. A paused remover re-verifies its `claim_id` inside each managed retire batch and before `DELETE FROM sources`, aborting with `source_changed` (`episode_cleanup_claim_lost`) or `source_referenced` if superseded.

## Schema compatibility & downgrade

- **Pre-episodes brains (neither table present):** Removal degrades cleanly via `to_regclass` (never raising `25P02` inside transactions) and preserves original non-episode behavior.
- **Half-migrated brains (only one of `episode_enrollments` or `episode_source_cleanup_claims` present):** All removal and enable interlocks fail closed with `migrations_pending`.
- **Downgrade to unaware removers:** Release episode bindings via confirmed `gbrain episodes purge` before downgrading to a binary without episode-aware source removal; any remaining binding is still protected by the physical `ON DELETE RESTRICT` foreign key.
