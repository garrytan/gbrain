---
section: Fixed
---

- Bounded concurrent Postgres vector fallback admission and adaptive speculative-walk cooldown are now enabled by default for fresh and upgraded Postgres installs to stop cold-cache/IOPS-saturated searches from thrashing the database on concurrent fallback scans.
- Speculative HNSW walks share an 8 s walk budget with an automatic 15 s cooldown after cancel overruns or timeout bursts; serialized post-timeout/pressure fallback pools receive a fresh per-attempt 8 s execution budget once admitted so walk overruns or FIFO queue waits do not starve slow fallback scans, isolated non-pressure walk timeouts still preserve pool widening and selective exact fallback, and any underfilled or shed fallback explicitly discloses degraded coverage instead of failing silently.
- Operators can opt out at any time with `gbrain config set search.vector_bounded_fallback off` and re-enable with `on` or `gbrain config unset search.vector_bounded_fallback` (takes effect immediately in the writing process, and within 15 s in other processes).
