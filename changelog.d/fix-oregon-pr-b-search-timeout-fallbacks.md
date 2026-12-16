**Hybrid search and keyword lookups now fall back cleanly when PostgreSQL cancels a slow search query instead of crashing or returning empty results.**

### Fixed
- Fall back from timed-out empty vector arms to keyword search in hybrid search instead of keeping an empty vector arm that bypassed the keyword fallback path.
- Keep vector arms active when partial salvage rows arrive before a deadline, and continue returning legitimate empty results when vector search completes without timing out.
- Catch PostgreSQL statement-timeout cancellations in keyword page reads, MCP keyword-only searches, and keyless recall so callers receive honest degraded results rather than unhandled database errors, while still propagating caller cancellations and non-timeout database errors.
- Report timed-out empty keyword pages clearly in both structured and CLI count summaries instead of displaying a misleading "No more keyword matches." notice.
