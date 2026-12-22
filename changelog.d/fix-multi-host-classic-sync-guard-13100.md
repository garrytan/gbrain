---
important: data-loss
---
**Guard multi-host classic sync against stale-host full-sync fallbacks and reverse tree-to-tree soft-deletes (#13100).**

### Fixed
- Added a pre-policy stale-host bookmark guard in `src/commands/sync/preflight.ts` that stops classic incremental sync before `syncAccessPolicyAt`, full-sync fallback, or tree-to-tree diffing whenever another host recorded a bookmark for the source's current incarnation that `HEAD` does not contain.
- Added an incarnation-aware syncer lookup (`readNotifierSyncerHost` / `readRecordedSyncerHost`) and switched host identity reads in preflight to `existingHostIdFor(engine)` so `--dry-run` and refused runs never mint `host.json` and stale-host runs never overwrite `sources.upstream_commit`.
- Added the dedicated `behind_other_host` partial reason across `SyncResult`, `buildPartialResult`, `isFailedPartial`, `printSyncResult`, `syncOutcome`, delegated sync exit handling, and the dream cycle so behind-host stops exit non-zero and warn truthfully without misreporting `git pull failed`, while preserving single-host `git reset --hard`, fast-forward-plus-commit progression, and explicit `gbrain sync --full` overrides.
- Deepened fresh shallow checkouts with SSRF-hardened `git fetch --unshallow` during live pull-enabled sync before refusing `behind_other_host`, and gated `settleRunMarkers` on `syncOutcome === 'synced'` in both the `sync` minion handler and legacy serve-sync runner so refused behind-host runs preserve pending wanted markers without spawning retry loops.
