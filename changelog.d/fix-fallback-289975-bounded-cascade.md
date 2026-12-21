---
bump: patch
---

**Bound concurrent Postgres vector fallback admission under a shared cumulative deadline with adaptive walk-pressure cooldown.**

### Fixed
- Enforce one shared cumulative vector deadline across speculative index walks, scope scans, pooled candidate attempts, and exact fallbacks in `src/core/search/vector-pool.ts` and `src/core/postgres-engine.ts`, deducting actual elapsed walk wall time including Postgres cancellation overshoot.
- Add per-engine bounded FIFO admission and adaptive speculative-walk pressure cooldown in `src/core/search/vector-fallback-admission.ts`, bypassing doomed concurrent `indexWalkSql` scans after I/O-saturated `57014` cancel overruns or timeout bursts, capping concurrent post-timeout pool and exact scans to one per engine, self-healing via a single recovery probe, and blocking full-table exact scans during active walk pressure while keeping non-pressure selective exact fallback enabled.
- Preserve partial walk and pool rows on timeout or admission shedding with explicit `underfilled` and `incomplete` metadata, and retain `vector_pool_underfilled` on empty vector fallback in `src/core/search/hybrid/keyword-only.ts` so incomplete coverage is never omitted silently.
