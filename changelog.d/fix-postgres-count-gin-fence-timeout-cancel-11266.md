---
important: regression
---
**Keep Postgres keyword page counts on the GIN index, cancel timed-out counts on the server, and keep exact probes active when OR fallback is off.**

### Fixed
- Fence Postgres keyword page-count and keyword-mode page scans with `OFFSET 0` across chunk-driven reads, broad single-index source or type scopes, and slug-handle count unions so Postgres stays on `idx_chunks_search_vector` instead of scanning `idx_chunks_page`, while narrow or small-share source and type scopes keep their selective page-driven join.
- Cancel in-flight Postgres keyword count queries via `requestSignal` and a fenced `CancelRequest` as soon as the count deadline expires, stopping timed-out counts from churning disk I/O until the connection statement timeout.
- Decouple exact identifier probes and slug-handle lookups from `search.keywordOrFallback` via `SearchOpts.recallProbes` so disabling the broad OR retry in hybrid search keeps exact identifier and handle recall active while precision callers remain strict-AND only.
