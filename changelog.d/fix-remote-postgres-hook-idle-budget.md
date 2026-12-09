**Remote Postgres hooks now survive idle pool reconnects without dropping context injection.**

### Fixed
- Added `GBRAIN_POOL_IDLE_TIMEOUT_S` (default 20 s, `0` disables idle closing) across all Postgres pools so operators on remote poolers can keep connections warm without breaking idle pool drain or scale-to-zero defaults (#11278).
- Widened `user-prompt` and `session-start` hook and resolve-IPC budgets for non-loopback Postgres URLs so cold DNS, TLS, and pooler reconnects after idle pauses no longer degrade to `server_budget` while keeping local PGLite and loopback Postgres budgets unchanged (#11278).
