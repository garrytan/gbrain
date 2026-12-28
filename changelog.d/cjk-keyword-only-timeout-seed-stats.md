**The #9936 CJK keyword-only timeout e2e test seeds its chunks with honest statistics so its set-up runs in about 50 s however the test file before it left the shared Postgres tables.**

### Fixed
- test/e2e/cjk-keyword-only-timeout-9936-postgres.test.ts seeds a small first chunk tranche, runs ANALYZE, then inserts the rest, so the per-row `chunk_fts` trigger plans its `content_chunks` foreign-key probe from real row counts instead of a just-truncated table's empty statistics.
