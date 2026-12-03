**Prevent and detect duplicate stale pages across `gbrain import` and `gbrain sources add` / `sync`, and show the source on every search, query, and recall hit.**

### Fixed
- Refuse `gbrain sources add <id> --path <dir>` with `overlapping_path` when live pages from that directory already exist in another source from a prior `gbrain import`, unless the earlier copies were deleted or `--force` is passed (with a warning and `duplicate_import` details).
- Warn after `gbrain sync` when a synced source overlaps live pages in an earlier imported or unsynced `default` source.
- Prefer fresher actively synced twins over stale unsynced `default` copies in unqualified `get_page`, `search`, `query`, and keyless `recall` while preserving explicit `--source` pins, newer edits made directly on `default`, and remote private-page access rules.
- Include federated sources in unqualified CLI `gbrain recall --query` and display `[source_id]` on every CLI `search`, `query`, `search --explain`, and `recall` hit.

<!-- behavior-change: duplicate_import_and_search_source_gst4957 -->
