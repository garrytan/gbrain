**Stop `gbrain repair prune-noisy-mentions` from flooding `belief_events` on sources without a completed belief baseline and add `--dry-run` preview support.**

### Fixed
- Skip per-origin `lockPageKeys`, `readBeliefState`, and `link.retracted` journaling in `gbrain repair prune-noisy-mentions` when an origin source has no completed belief ledger baseline (off, stopped, or an incomplete `coverage.started` run), eliminating per-edge `belief_events` write amplification and origin lock contention during bulk pruning while keeping the full target-page TOCTOU guard intact.
- Record an atomic invalidation marker (and report `invalidated_baselines` in prune output) whenever fast-path pruning deletes rows under an open incomplete `coverage.started` baseline so `gbrain beliefs enable` stops at the next batch boundary and restarts from a clean post-prune baseline with zero ledger drift or preimage gaps.
- Keep completed belief baselines (`coverage.complete`) fully ledger-consistent during `prune-noisy-mentions` while capping per-transaction journaled origin pages at 500 to bound lock hold times.
- Accept `--dry-run` on `gbrain repair` as an explicit preview alias and refuse conflicting `--dry-run --apply` invocations with a preview-first hint.
