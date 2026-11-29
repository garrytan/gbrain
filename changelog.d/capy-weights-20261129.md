**Refresh CI test shard timing maps across unit, serial, and end-to-end suites so test runs stay balanced and weighted.**

### Changed
- Updated `scripts/test-weights.json`, `scripts/serial-weights.json`, and `scripts/e2e-weights.json` (plus their `.metadata.json` provenance files) from green `master` CI runs on 2026-11-29, lowering unweighted test file shares to 0.17% (unit), 0.20% (serial), and 0.60% (E2E) with zero dead entries.
