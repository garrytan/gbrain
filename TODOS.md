# TODOS

Active work is tracked in [GitHub Issues](https://github.com/garrytan/gbrain/issues). The historical 10,190-line backlog moved to [`internal/archive/TODOS.md`](internal/archive/TODOS.md).

## CI-pinned active items

The three entries below stay here because automated CI guards validate them at the repo root (`.github/nightly-known-red.tsv` via `.github/workflows/nightly-watch.yml`, and `scripts/scale/watchdog.ts`).

- [ ] **P2 — Refresh diverged-publish child waits 0 s for the push lock (#8975).** **What:** a refresh whose checkout diverged publishes through a child that runs `commit-push` with `GBRAIN_PUBLISH_LOCK_WAIT_SECONDS=0` (`publishInChild` in `worktree-refresh.ts`), so a refresh tick racing another committer refuses `push_unconfirmed` instead of waiting its turn. The busy-agent soak cell's mode (h) shows it as an informational red, parked by its `.github/nightly-known-red.tsv` row. **Fix:** give the child the normal push-lock wait, then delete the known-red row. **Effort:** S. **Priority:** P2.
- [ ] **P2 — PGLite bulk-embedding cost at 20k+ chunks.** **What:** per-batch `vectors` time grows from 2.1 s to 6.3 s across 40 batches of 500 pages on PGLite (173 s total vs 56 s on Postgres); tracked by `scripts/scale/watchdog.ts` (X5). **Fix:** monitor the 50k promotion runs and profile `gbrain embed` if batch times keep climbing. **Effort:** M. **Priority:** P2.
- [ ] **P2 — Rust engine import needs the persistence_journal capability.** **What:** on master, `gbrain import` on a Rust brain refuses with `engine_capability_missing` (readLedgerSource needs `persistence_journal`), so the Engine pre-gate nightly fails on its Rust check every night. Its `.github/nightly-known-red.tsv` row keeps that one refusal on a standing known-red issue; any other failure in that job opens its own incident. **Fix:** land the Rust persistence_journal support, then delete the known-red row. **Effort:** M. **Priority:** P2.
