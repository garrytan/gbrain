**OpenClaw core memory fetches now use a dedicated 2500ms timeout, run independent database reads concurrently, and log a rate-limited warning on timeout.**

### Fixed
- Decoupled `openClawCoreLane` from `CHECKPOINT_POLL_TIMEOUT_MS` (600ms) with a dedicated `CORE_FETCH_TIMEOUT_MS` (2500ms) ceiling while keeping checkpoint manifest polling at 600ms (Fixes #12048, reported by @PropFunderBrett).
- Parallelized independent metadata reads in `refreshCoreFromEngine` while keeping trust-identity validation strictly before core page assembly to cut remote Postgres and Supabase transaction-pooler round-trips.
- Wired `api.logger?.warn` from the OpenClaw context-engine plugin through `createGBrainContextEngine` into `openClawCoreLane` so genuine over-ceiling timeouts still fail open while emitting a rate-limited, content-free warning.
