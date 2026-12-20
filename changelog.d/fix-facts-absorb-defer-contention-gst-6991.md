**Transient writer lock contention before fact extraction now defers without burning retries, and `gbrain facts retry-dead` gains read-only `--dry-run` and idempotent `--apply` recovery.**

### Fixed
- Defer pre-extraction `facts-absorb` writer lock contention (`writer_lock_unavailable`) with bounded jittered backoff instead of incrementing `attempts_made` or parking jobs as `dead`, while preserving existing retry and refusal behavior for all other errors and passing deferrals cleanly through provider cooldown wrappers.
- Surface long-waiting `delayed` `facts-absorb` jobs (>1 hour) in `gbrain doctor` so persistent writer lock stalls remain visible after 24-hour `ingest_log` retention.
- Extend `gbrain facts retry-dead` with structured `--dry-run` inventory classification (100% reconciliation across 5 disjoint categories) and revision-checked, TOCTOU-guarded, idempotent `--apply` recovery for dead jobs previously stranded by pre-admission writer collisions.
