---
bump: patch
---

**Default-on bounded concurrent Postgres vector fallback admission under a shared cumulative deadline with adaptive walk-pressure cooldown.**

### Fixed
- Enforce one shared cumulative vector deadline across speculative index walks, scope scans, pooled candidate attempts, and exact fallbacks in `src/core/search/vector-pool.ts` and `src/core/postgres-engine.ts`, deducting actual elapsed walk wall time including Postgres cancellation overshoot while granting queued serialized pool scans a full execution floor so queue wait never starves slow scans into empty responses.
- Enable per-engine bounded FIFO admission and adaptive speculative-walk pressure cooldown by default on fresh and upgraded Postgres brains in `src/core/search/vector-fallback-admission.ts`, bypassing doomed concurrent `indexWalkSql` scans after I/O-saturated `57014` cancel overruns or timeout bursts, capping concurrent post-timeout pool and exact scans to one per engine instance, self-healing via a single generation-gated recovery probe, and blocking full-table exact scans during active walk pressure while keeping non-pressure selective exact fallback and `scopeScanSql` enabled.
- Provide a single binary explicit operator opt-out via `gbrain config set search.vector_bounded_fallback off` (default `on`) validated in `src/commands/config/keyword-timeout-value.ts` and preserved across `gbrain search modes --reset` and `gbrain doctor`, taking effect immediately in the writing process and on the next request snapshot or within 15 seconds in other processes without restart, while preventing misconfiguration into a deadline-only mode.
- Preserve partial walk and pool rows on timeout or admission shedding with explicit `underfilled` and `incomplete` metadata, and retain `vector_pool_underfilled` on empty vector fallback in `src/core/search/hybrid/keyword-only.ts` so incomplete coverage is never omitted silently.
