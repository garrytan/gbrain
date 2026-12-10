---
important: regression
---

**Fixed `statement_timeout` failures in `embed --stale --facts` and `doctor --only fact_take_vectors` on large Postgres brains.**

### Fixed
- **Prevented quadratic `fact_withdrawals` Merge Anti Joins on unanalyzed Postgres tables (#11350, reported by @PropFunderBrett)** — Fact-embedding census, repair batches, vector-coverage checks, and sibling multi-row withdrawal queries now precompute fact fingerprints once per candidate fact behind an `OFFSET 0` lateral barrier and key withdrawal anti-joins strictly on `fact_hash` so Postgres never recomputes fingerprints per `(fact, withdrawal)` pair.
