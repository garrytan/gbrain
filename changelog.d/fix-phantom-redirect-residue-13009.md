---
important: data-loss
---
<!-- behavior-change: phantom_redirect_residue_protection_13009 -->
**Prevent phantom redirect and automatic retention purges from deleting root stub pages that hold unmoved data.**

### Fixed
- Expanded phantom-redirect residue checks into a shared static SQL leaf (`src/core/engine-sql/phantom-residue.ts`) covering all 23 unmoved page-referencing stores (including `files` bound by `page_id` or slug-only with matching or `NULL` `source_id`, `raw_data`, `entity_identities`, `takes`, non-empty `tags`, `timeline_entries.event_page_id`, `link_transitions`, `link_edge_proposals`, `page_aliases`, `open_loops`, `guest_marks`, `guest_promotions`, `page_label_guards`, `secret_store_occurrence`, `synthesis_evidence`, `core_edit_notices`, `write_gate_holds`, `drift_decisions`, `page_body_manifest`, active `page_body_stagings`, `take_proposals`, `pinned_questions`, and `question_evidence`) while continuing to redirect genuinely empty stubs (including empty `tags: []`). Reported by @DaCal90 (#12737, #13009; supersedes #12752).
- Closed destructive-boundary concurrency races across both unmanaged (`tryRedirectPhantom`) and managed (`preparePhantomMerge`, `preparePhantomDelete`) phantom redirects by locking `pages(id) FOR UPDATE` as a separate SQL statement before re-checking unmoved residue so PostgreSQL `READ COMMITTED` waits on concurrent `FOR SHARE` and `FOR KEY SHARE` writers and inspects a fresh MVCC snapshot.
- Added an automatic-purge hold (`phantom_redirect_residue_unreviewed`) across unmanaged and managed retention purges (including destructive-boundary `FOR UPDATE` rechecks in `purgeExpired`, `expireRecordedTombstones`, and `prepareDeletePageMutation`) so already-soft-deleted phantom tombstones from earlier releases remain recoverable past `purge.retention_hours` without blocking bare phantom tombstones, intentional user deletes, `origin_twin` tombstones, or consented manual `gbrain pages purge-deleted --yes`.
- Added read-only detection and recovery guidance in `docs/guides/troubleshooting.md#phantom-redirect-residue` distinguishing recoverable pre-purge tombstones from already-purged records requiring backup restoration.
