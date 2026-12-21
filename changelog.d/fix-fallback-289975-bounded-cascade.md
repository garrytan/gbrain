---
bump: patch
---

**Enable bounded concurrent Postgres vector fallback admission and adaptive speculative-walk cooldown by default with explicit opt-out.**

### Fixed

- Enabled per-engine bounded concurrent Postgres vector fallback admission and adaptive speculative-walk cooldown by default on fresh and upgraded Postgres installs to stop cold-cache and IOPS-saturated searches from thrashing the database on concurrent fallback scans.
- Bounded speculative HNSW walks to an 8 s walk budget with an automatic 15 s cooldown after cancel overruns or timeout bursts; serialized post-timeout and pressure fallback pools receive a fresh 8 s execution budget once admitted so walk overruns or FIFO queue waits do not starve slow fallback scans, isolated non-pressure walk timeouts still preserve pool widening and selective exact fallback, and any underfilled or shed fallback explicitly discloses degraded coverage instead of failing silently.
- Added explicit opt-out via `gbrain config set search.vector_bounded_fallback off` (re-enable with `on` or `gbrain config unset search.vector_bounded_fallback`, taking effect immediately in the writing process and within 15 s in other processes), excluded from `gbrain search modes --reset` and `gbrain doctor` search-mode drift checks.
