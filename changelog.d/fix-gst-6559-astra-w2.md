**Make connector sync resumable across stops, verify live upgrade contents, embed standalone catalogs, and fix compact remote doctor discovery and scoped health SQL (GST-6559).**

<!-- behavior-change: connector_sync_resume_and_exit_gst6559 -->
<!-- behavior-change: integrations_recipe_exit_codes_gst6559 -->

### Fixed
- Connector sync now persists source-scoped full repair checkpoints, prints runnable resume commands with explicit source, brain, and bounds, adds `--cancel-repair`, and exits 11 on resumable bound stops or 1 on errors and no-progress stops.
- Background connector sync now coalesces only equivalent nonterminal jobs, forwards `windowDays` (including 0) and `embed`, defers distinct-source runs on provider lock contention instead of completing empty, and prints one JSON receipt.
- Upgrade matrix snapshots now verify live inline and segmented page bytes, preserve duplicate rows on nullable fact keys and timeline entries, and compare prose fields literally while canonicalizing JSONB frontmatter.
- Standalone binaries now load embedded skillpack and integration recipe catalogs ahead of working-directory directories, exit non-zero on missing, unknown, or ambiguous recipe IDs, and run a compiled empty-directory and hostile-cwd smoke check during release builds.
- Remote doctor now discovers `run_doctor` through `request_tools` once when advertised on compact hosts, writes one JSON document on refusal, and keeps timeout, rate-limit, auth, and malformed-response errors distinct with a redacted trace ID.
- Scoped `getHealth` queries now filter live pages in scope before aggregating chunks, avoiding full `content_chunks` scans while keeping unscoped hash aggregation unchanged.
