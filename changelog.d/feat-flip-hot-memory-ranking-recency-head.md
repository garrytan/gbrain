<!-- behavior-change: hot_memory_ranking_default_recency_head_gst5786 -->
**`context.hot_memory.ranking` now defaults to `recency_head`, recovering quiet-weekend standing notes that the old 24-hour window dropped while keeping fresh turns intact.**

### Changed
- Flipped the default of `context.hot_memory.ranking` from `recent` to `recency_head` across `turn_context` and `context_pack`, giving unset brains 90-day session-first backfill, a protected 25% newest-first recency head, and capture-cluster ACT-R tail scoring with zero database migrations and zero Rust changes.
- This Step 1 default recovers quiet-weekend notes that the 24-hour window dropped (5 of 10 primary notes in the counted `sb2-03` benchmark, lifting quiet-gap `pass@1` from `0.0%` to `48.8%` with `100/100` fresh turns and `0` hijacks) and does not yet recover every older note while persistent cross-day reinforcement tracking remains queued for Step 2.
- Kept `recent` explicitly supported as the opt-out mode so brains that want legacy 24-hour-only fallback behavior and wire payloads without `lane` or `reinforced_days` can run `gbrain config set context.hot_memory.ranking recent`, kept `reinforced` reserved for Step 2, and kept passive MCP `_meta.brain_hot_memory` defaulting unset keys to `recent` while always keeping its 24-hour fallback window.
