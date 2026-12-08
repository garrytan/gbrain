---
important: regression
---

**Fix bare `gbrain sync` bypassing the live-autopilot guard on env-configured Postgres hosts.**

### Fixed
- Recorded non-secret engine kind, persistence brain UUID, and a credential-free SHA-256 database URL fingerprint on `autopilot.heartbeat.json` (written mode `0600`, refreshed per cycle) so `probeLiveAutopilot` can verify which database a live local autopilot daemon targets without reading credentials from disk.
- Updated `src/commands/sync/autopilot-guard.ts` to match live local autopilot daemons and local `gbrain jobs work` workers on Postgres hosts configured through `~/.gbrain/.env` or container environment variables (`DATABASE_URL` / `GBRAIN_DATABASE_URL`), including pre-restart daemons via persisted `.env` values and PID-pinned database corroboration, while failing closed on cross-database, cross-engine, and unparseable target overrides and preserving same-host pause/disable checks.
- Added regression coverage for `.env`-configured and pure container-env Postgres hosts, managed drain-lease follow skipping, local worker queue discovery, `GBRAIN_SYNC_NO_DELEGATE=1` and explicit flag opt-outs, and cross-database override isolation.
