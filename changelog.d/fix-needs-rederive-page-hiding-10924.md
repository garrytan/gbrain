**Cross-source derived pages marked for re-derivation after a purge now stay hidden across all read surfaces and survive deletion of the purged input's source.**

### Fixed
- Pages in another source marked `needs_rederive` by `gbrain delete --purge` (whose `deleted_at` remains NULL) are now hidden across keyword, vector, title, exact-scan, and hybrid search, HTTP and MCP read endpoints, `grade_takes` evidence and candidate selection, page listing and lookup, chunks, links, graph traversal, tags, versions, core memory, export, reflex reads, and child facts, takes, and timeline projections across PGLite, Postgres, and the Rust store (#10924).
- `hideDerivedRows` now records each `needs_rederive` mark under the derived row's own `source_id` (and refreshes `source_id` on conflict) so deleting the purged input's source no longer cascades and un-hides marked pages on surviving sources, while also clearing `query_cache` on trust-propagation and purge-mirror re-marks.
