**CI test shard weights now live in GitHub Actions cache and per-run artifacts instead of git commits, and the typecheck runner now clears stale incremental cache and retries cold on a timeout.**

### Changed
- Removed the ten generated shard-weight and metadata JSON files from git history, moved rolling shard-weight storage to GitHub Actions cache with per-run frozen artifacts and deterministic uniform cold fallback across the unit, serial, E2E, Postgres arms, and stress workflows, added `scripts/ci-shard-weights.ts` for bounded 5-run median cache updates on `master`, and replaced `scripts/check-weight-coverage.ts` with `scripts/check-no-committed-shard-weights.ts` so generated weight maps cannot return to git.
- Retired the external nightly shard-weight PR automation so master history no longer receives automated 10,000-line JSON refreshes.

### Fixed
- `scripts/ci-typecheck.sh` now treats a warm incremental `tsc` timeout (exit 124) the same as a warm abort (exit >128) by deleting `node_modules/.cache/gbrain-typecheck.tsbuildinfo` and retrying once cold, while leaving normal type errors (exit 1 or 2) untouched and avoiding a second retry if the cold run itself times out.
