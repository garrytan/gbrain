---
important: data-loss
---
**Prevent the managed conversation archive from silently deleting archived messages when a pending coordinator write publishes late and the harness drops earlier turns (#13028).**

### Fixed
- Preserve the last confirmed ledger hash, message ids, and metadata alongside pending coordinator receipts in `src/core/transcripts/archive.ts`, so a source reset or compaction after a late-published or in-flight write keeps the archived day page intact instead of overwriting it.
- Guard empty `pending.requests` arrays against vacuous commit promotion, evaluate the read-only shrink guard ahead of dry-run planning, avoid comparing failed or cancelled receipts against uncommitted message ids, protect multi-part partial commits, and release `archive_open_day` embedding holds when promoting a committed pending receipt in the kept branch.
- Maintain backwards compatibility with legacy persisted archive ledger entries that recorded `pending` without a top-level `hash`.

<!-- behavior-change: archive_pending_receipt_shrink_guard_13028 -->
