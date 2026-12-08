**Fix all 11 pre-deploy telemetry client and Supabase backend blockers.**

### Fixed
- Add durable withdrawal markers and atomic advisory-locked ingest refusal in `G001_gbrain_telemetry.sql` so late or concurrent ingest requests can never recreate a forgotten install record.
- Enforce a 50,000-byte incremental streaming cap in `gbrain-telemetry-ingest` so chunked request bodies over the limit fail immediately with HTTP 413.
- Stop `gbrain-telemetry-pulse` from caching a fresh ok response when the latest release lookup fails, serving stale cache with its original `refreshed_at` or HTTP 503 when cold instead.
- Validate required aggregate fields, version ceiling and fresh `refreshed_at` in both `gbrain telemetry pulse` and `supabase/gbrain-telemetry/verify.sh`, plus end-to-end forgotten install refusal in `verify.sh`.
- Stamp queued telemetry events and daily count buckets with `consent_epoch`, recheck consent under `queue.lock` immediately before `fetch`, prune unsendable rows while recording `last_attempt_at` on every settle, and fail closed to `GBRAIN_TELEMETRY=off` when a checkout `.env` triggers quarantine.
- Record CLI command outcomes and rendered error codes once per process at the canonical exit seam, including failures exiting via `process.exit` or `exitCliError`, and verify `--yes` never sets a telemetry tier.
