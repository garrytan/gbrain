**Prevent bare `gbrain sync` from blocking synchronously when live autopilot is already syncing the brain.**

<!-- behavior-change: bare_sync_live_autopilot_gst5669 -->

### Fixed
- Added a canonical leaf autopilot liveness probe (`src/commands/autopilot-liveness.ts`) that verifies lock PID ownership, disabled and paused markers, and heartbeat freshness before deciding whether autopilot is live, failing open whenever the daemon is absent, paused, disabled, dead, or stale.
- Made bare unscoped `gbrain sync` (and `gbrain sync --json`) return immediately instead of running a blocking synchronous drain or following a drain lease for up to an hour when live `gbrain autopilot` (or a live managed Postgres resident notifier) is already active, reporting current freshness, recording a wanted marker and queueing or coalescing a single-flight background sync job when behind, and naming fast status commands plus the new `--foreground` override.
- Bounded lock contention on scoped `gbrain sync --source <id>` runs under live autopilot when no `--foreground`, `--timeout`, or `--hard-deadline` flag is passed by recording a wanted marker and returning the canonical resumable `drain_lease_held` status immediately when another healthy drainer already holds the source's drain lease.
- Updated agent skills and live-sync documentation to direct agents to verify with `gbrain get <slug>` or `gbrain sync status --source <id>` (or nudge via `gbrain sync trigger --source <id>`) when autopilot is live rather than invoking bare `gbrain sync`.
