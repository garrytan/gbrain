**Fix migration 0.32.2 verification for CLI-origin fenced facts and segmented pages, and refuse unsupported `--skip-verify` on `gbrain apply-migrations`.**

### Fixed
- Migration 0.32.2 verification now compares live `cli:`-origin fenced facts like-for-like against indexed rows (including `cli:`-only fenced pages) while keeping fence-less conversation-miner rows excluded and deleted-page `all_expired` semantics intact (#10995).
- Migration 0.32.2 verification now reads segmented canonical pages through the bounded generation-pinned segmented reader instead of rejecting them with `page_body_segmented`, failing loudly if a read is incomplete or races with a revision change (#10996).
- `gbrain apply-migrations` now refuses the unimplemented `--skip-verify` flag with exit 2 (`unknown_flag`) and removes it from help and public-surface docs instead of silently ignoring it (#10997).

<!-- behavior-change: apply_migrations_refuse_skip_verify_10997 -->
