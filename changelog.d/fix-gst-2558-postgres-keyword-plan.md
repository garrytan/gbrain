**Postgres keyword search, title search, and pending-projection counts now stay on their indexes on large brains instead of falling back to slow scans or timing out.**

### Fixed
- Owner-scope Postgres keyword search and OR retries now stream bounded candidates from the chunk full-text index with primary-key page probes, avoiding full table scans and page-to-chunk loops on common or skewed terms.
- Strict keyword page counts and paged keyword reads now drive from the chunk full-text index instead of walking every page in the brain, with an exact bounded first phase for counts and per-page pre-deduplication for paged reads.
- Chunk-grain keyword search now runs with the keyword work-memory setting, narrow candidate ranking, and index-driven page probes on unfiltered queries.
- Keyword OR rarity probes now run inside bounded, JIT-off read transactions using chunk-driven index probes, staying fast even when table statistics are stale or missing.
- Search visibility checks against `needs_rederive` now use a hashed anti-check so restricted queries no longer fall into quadratic nested-loop anti-joins when visibility subplans inflate page scan cost estimates.
- Local title cut ranking now probes candidate pages by primary key instead of re-scanning the pages table, and per-word title rarity probes stop at the result limit instead of ranking every match of a common word.
- Pending-projection coverage counts now match the partial waiting index and evaluate projection class once per row.
