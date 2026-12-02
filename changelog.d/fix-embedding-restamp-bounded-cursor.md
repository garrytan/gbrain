**Embedding signature restamp now scans pages in bounded primary-key windows with a persisted cursor, preventing Postgres statement timeouts on large brains.**

### Fixed
- Replaced the unbounded correlated chunk scan in the maintenance embed phase's free signature restamp with bounded primary-key page windows and a single grouped `content_chunks` readiness check over each window's eligible page IDs, so large Postgres brains with many unembedded or retired-model low-ID pages no longer hit `statement_timeout` and repeatedly trigger `embedding_restamp_stalled`.
- Persisted the restamp scan cursor in brain config (`embed.restamp.cursor`) bound to the active embedding signature and column so each run picks up where the last stopped, wraps back to zero past the end of `pages`, and resets automatically when the active embedding signature or column changes.
