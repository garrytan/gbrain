**Added opt-in `context.hot_memory.ranking` with 90-day quiet-weekend recovery, a protected 25% recency head, and capture-cluster ACT-R ranking for SessionStart and turn context.**

### Added
- Registered the DB-plane config key `context.hot_memory.ranking` (`recent` default, `recency_head`, and `reinforced` reserved for persistent reinforcement) with zero schema migrations, zero extra serial round trips, and zero extra fact-table queries in default `recent` mode.
- Added `src/core/facts/reinforcement.ts` implementing a protected `ceil(topK / 4)` newest-first recency head, session-first 90-day backfill on `turn_context` and `context_pack` (respecting `context.hot_memory.session_only`), and blended ACT-R power-law tail scoring over same-domain multi-day capture clusters.
- Emitted additive `lane` and `reinforced_days` metadata on ranked hot-memory facts when `context.hot_memory.ranking` is enabled while keeping default `recent` wire payloads byte-identical.

### Fixed
- Partitioned raw hot-memory candidates through activation control before duplicate collapsing in ranked mode so a withheld newer copy never hides an eligible older duplicate, while preserving transcript quote provenance across collapsed cluster members.
- Anchored dated fenced markdown facts with a past `valid_from` to `valid_from` rather than re-parsed `created_at`, blocking dated fence-sync re-parses within the bounded candidate pool, untrusted external rows, unconfirmed flagged rows, and quoted chat rows from hijacking the protected recency head (undated fenced rows and store-level anchor ordering remain in Step 2).
- Hardened the hot-memory cache key with collision-free JSON serialization across session identity, ranking mode, `topK`, widened fallback, and source identity, over-fetched past `priorContextText` on turn-context assembly, mapped kept `context_pack` fact IDs across local and remote outputs, and preserved pinned recency-head facts during token-budget trimming.
