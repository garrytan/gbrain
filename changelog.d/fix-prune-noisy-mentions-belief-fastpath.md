**Stop `gbrain repair prune-noisy-mentions` from flooding `belief_events` on sources without a completed belief baseline and add `--dry-run` preview support.**

### Fixed
- Skip per-origin `lockPageKeys`, `readBeliefState`, and `link.retracted` journaling in `gbrain repair prune-noisy-mentions` when an origin source has no completed belief ledger baseline, eliminating per-edge `belief_events` write amplification and origin lock contention during bulk pruning while keeping the full target-page TOCTOU guard intact.
- Atomically stop any open incomplete `coverage.started` baseline with one canonical `coverage.stopped` row under `sources FOR UPDATE` (reporting `stopped_incomplete_baselines` in prune output) before running the fast path so concurrent writers never misattribute pruned edges and `gbrain beliefs enable` builds a fresh post-prune baseline cleanly.
- Collapse repeat unchanged `baseline` events in `readPageAtTime` replay so `known_as_of` reads on unedited pages remain available after a stop and re-enable cycle.
- Keep completed belief baselines (`coverage.complete`) fully ledger-consistent during `prune-noisy-mentions` while capping per-transaction journaled origin pages at 500 to bound lock hold times.
- Accept `--dry-run` on `gbrain repair` as an explicit preview alias and refuse conflicting `--dry-run --apply` invocations while preserving every original limit and scope flag.
