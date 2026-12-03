**CI test-sharding timing weights are refreshed from the December 2 nightly runs so unit, serial, and end-to-end shards stay balanced.**

### Changed
- Updated `scripts/test-weights.json`, `scripts/serial-weights.json`, `scripts/e2e-weights.json`, and their `.metadata.json` files from the December 2, 2026 nightly Test (`46834206050`) and full E2E (`46823566957`) runs, reducing unweighted test shares to 0.41% (unit), 0.00% (serial), and 0.68% (E2E) with zero dead entries.
