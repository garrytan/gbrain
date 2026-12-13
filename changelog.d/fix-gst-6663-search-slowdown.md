**Speed up date-bounded vector rescue and rare-term lexical tail lookups during hybrid search.**

### Fixed
- Narrow calendar-date vector searches now probe the existing expression index on `pages` and run an exact scoped chunk scan instead of falling back to full-table sequential scans of `content_chunks`, and date-bounded eligibility witnesses stay fenced on page-to-chunk lookups across both narrow and wide date windows.
- Hybrid search rare-term tail retrieval now checks term rarity first under `orFill: 'rare'` and queries only genuinely rare terms (at most 400 matching chunks) rather than scanning common-word OR pools on every scarce-strict query, eliminating false `candidate_budget` warnings and common-word tail noise while keeping keyless `orFill: true` and zero-strict fallbacks intact.
