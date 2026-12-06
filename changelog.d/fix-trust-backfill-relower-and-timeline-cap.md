<!-- behavior-change: trust_backfill_relower_and_inherit_cap_11106 -->
**`gbrain trust claim-sources --relower` now lowers backfilled child rows when their parent page is lowered, and inherited tiers from confirmed pages stay capped at your notes.**

### Fixed
- Lower backfilled and previously relowered takes, timeline entries, and fenced facts when their parent page is lowered, while leaving owner-confirmed and directly synced rows untouched, running direct lowerings and derived-page propagation atomically in one transaction.
- Prevent unclassified unknown pages from oscillating between `gbrain trust backfill` and `--relower`, keep explicitly lowered unknown rows from being re-raised by a later backfill, and queue page projection rebuilds when bulk trust tier updates change pages, takes, or fenced facts.
- Cap tiers inherited from confirmed pages at `operator_curated` during `gbrain trust claim-sources` and `gbrain trust backfill` so legacy and post-ceiling timeline entries, takes, and fenced facts never trigger `trust_raise_refused`.
- Surface database `trust_raise_refused` trigger refusals as the registered `trust_raise_refused` consent error (exit 3) instead of `internal_error` across trust backfill and trust CLI commands.
