**Inline `edit_page.section` appends and prepends can now omit `expected_revision` with an isolated durable 5-attempt conflict reprepare cap and strict multi-source and idempotency guards.**

### Added
- Allowed `edit_page` callers to omit `expected_revision` when targeting a single inline Markdown page section with `section.mode` set to `"append"` or `"prepend"` and no `section.occurrence`, while keeping `expected_revision` mandatory on `edits`, `section.mode` `"replace"`, `section.occurrence`, and segmented pages over 1 MiB.
- Added an isolated durable 5-attempt conflict reprepare counter with jittered 25-500ms backoff across unpublished and filesystem-recovery publication paths (separate from the preparation deadline budget), failing closed with `revision_conflict` and `conflict_reprepare_exhausted` metadata after five races and preserving replay idempotency.
- Required an explicit client `request_id` UUID on revision-less MCP `edit_page` calls (CLI auto-generates a UUID when omitted), required explicit `source_id` when a caller spans multiple writable or federated sources, enforced `revision_backfill_pending` and mid-flight segmented promotion guards, and preserved caller-intent replay digests when unquoting remote transcript-fenced section bodies.
- Updated MCP initialize instructions and `edit_page` descriptions within existing token and character budgets, added an unlisted-callable `request_tools` cue for `get_page` and `edit_page` on `--advertise verbs` sessions, and synced `docs/mcp/TOOL_REFERENCE.md`, `docs/CLI_REFERENCE.md`, `docs/guides/write-refusals.md`, `docs/protocol/MEMORY_VERBS_v1.md`, and bundled skills.

<!-- behavior-change: edit_page_section_revisionless_gst6468 -->
