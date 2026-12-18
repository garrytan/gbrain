**Keep local writes fast under compaction, preserve withdrawn and purged facts across restarts and imports, and fail closed when the store is missing.**

### Added
- **Local compaction controls and status tracking:** Added `--compaction-mode` (`defer`, `inline`, `background`, `manual`), `--compact-deadline-ms`, `gbrain-next index compact [--full] [--storage]`, and `gbrain-next index status` with atomic status persistence and cooperative shutdown draining.
- **Persistent fact withdrawal and purge enforcement:** Stored withdrawn and purged fact fingerprints across restarts, soft-deletes, permanent purges, and directory imports so forgotten or purged facts cannot quietly reappear.
- **Keyless fallback notice and build visibility:** Added a visible degraded notice on both CLI and MCP when running hybrid search in keyless mode, and embedded the build commit hash in `gbrain-next --version` and MCP server metadata.

### Changed
- **Non-blocking local writes and sharded segment caching:** Moved index compaction off the main writer lock, replaced full-overlay copying with a bucketed persistent overlay, sharded the segment page cache across 64 buckets, and compacted directory imports per batch to keep memory flat on large folders.

### Fixed
- **Missing-store doctor check:** `gbrain-next doctor` now reports a clear failure when the requested store is missing instead of passing against an uninitialized path, while `gbrain-next doctor --selftest` continues to validate the local binary.
- **Credential redaction and CLI flag handling:** Redacted key, backup-key, and encryption-key secrets in error envelopes and unknown-flag diagnostics without corrupting field-name error messages, and rejected invalid flag combinations on read-only and index commands.
