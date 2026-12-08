**Wire the live default opt-in telemetry endpoint after backend deployment.**

<!-- behavior-change: opt_in_telemetry_live_default_gst5723 -->

### Changed
- Point `src/core/telemetry/endpoint.ts` at the live shared Supabase telemetry project (`frugpmstpnojnhfyimgv.supabase.co`) with its public publishable key while keeping usage telemetry off by default until the user explicitly chooses `anonymous` or `community`.
- Keep all test runs isolated from the live telemetry origin when `GBRAIN_TEST_BLOCK_LIVE_TELEMETRY=1` or `NODE_ENV=test` is set (including explicit overrides pointing at production), bind consent and install IDs to the chosen endpoint so custom-server or pre-default installs never silently sync or forget against production, allow an explicit empty `GBRAIN_TELEMETRY_URL` to disable the endpoint, and fail closed when quarantining `GBRAIN_TELEMETRY_URL` or `GBRAIN_TEST_BLOCK_LIVE_TELEMETRY` from repository `.env` files.
- Update `docs/guides/telemetry.md` and `internal/archive/TODOS.md` to reflect the live backend deployment and first-run opt-in prompt.
