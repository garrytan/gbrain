**Cross-source derived pages marked for re-derivation after a purge now stay hidden across all read surfaces and survive deletion of the purged input's source.**

<!-- behavior-change: needs_rederive_restricted_role_grant_10924 -->

### Fixed
- Pages in another source marked `needs_rederive` by `gbrain delete --purge` (whose `deleted_at` remains NULL) are now hidden across keyword, vector, title, exact-scan, and hybrid search, HTTP and MCP read endpoints, `grade_takes` evidence and candidate selection, page listing and lookup, chunks, links, graph traversal, tags, versions, core memory, export, reflex reads, and child facts, takes, and timeline projections across PGLite, Postgres, and the Rust store (#10924).
- `hideDerivedRows` now records each `needs_rederive` mark under the derived row's own `source_id` (and refreshes `source_id` on conflict) so deleting the purged input's source no longer cascades and un-hides marked pages on surviving sources, while also clearing `query_cache` on trust-propagation and purge-mirror re-marks.
- `get_raw_data` now returns nothing for a page marked `needs_rederive`, the same as `get_page`. Export and engine migration still copy that page's raw data.
- Salience scores and the recent-salience list no longer count a take marked `needs_rederive`, on PGLite, Postgres, and the Rust store.
- Upgrading moves every `needs_rederive` mark that an older release filed under the purged input's source to the source of the row it hides (schema migration 348). Deleting a source and migrating between engines make the same repair, so the hidden row stays hidden.
- Engine migration keeps each link's origin page and each event timeline row's event page, so a link or event that was hidden on the old engine stays hidden on the new one, and it leaves out links and events whose origin or event page is deleted. It now stops when it cannot read a table's columns instead of skipping that table's rows.
- Searching for an exact slug finds the live page in another source when the first match is hidden, even when many newer pages share the slug as a prefix.
- Restricted Postgres `NOBYPASSRLS` read roles fail closed unless granted `SELECT` and a source-scoped policy on `needs_rederive` (added to the `docs/ENGINES.md` RLS recipe).
