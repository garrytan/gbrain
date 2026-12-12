**Keyword search pagination now carries `where`, `source_ids`, and `min_trust` in `next` and binds them into the cursor checksum.**

### Fixed
- Carried active `where`, `source_ids`, and `min_trust` filters in `match: "keyword"` `next` arguments while omitting empty no-op filter values so page-2+ requests stay within the original filter set and re-evaluate grants normally on every page.
- Bound `where`, `source_ids`, and `min_trust` canonically into `v: 2` cursor checksums while keeping zero-filter cursors rolling-compatible with pre-fix `v: 1` servers, and separated stale cursor format refusals from filter mismatches under `invalid_params` with runnable page-1 restart arguments for both MCP and CLI.
- Added limit-1 walk-equals-oneshot pagination conformance coverage across PGLite and Postgres 16 in `test/search-keyword-paging.test.ts` and `test/e2e/search-keyword-paging-parity.test.ts`.

<!-- behavior-change: keyword_paging_carries_filters_gst6558 -->
