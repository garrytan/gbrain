---
important: data-loss
---
**Stop automatic retention purges from hiding standalone derived pages, hold explicitly purge-hidden pages out of 72-hour auto-expiry with plain receipts, and add preview-first recovery via `gbrain repair hidden-derived-pages`.**

### Fixed
- Stopped automatic retention purge from cascading through or hiding standalone pages (dream patterns, people, companies, projects, notes, and saved answers) while continuing to hide atoms, chronicle events, synthesized concepts, and direct derived facts.
- Kept explicit `delete_page --purge` hiding every derived page while holding non-restatement derived pages out of automatic 72-hour retention expiry (including pre-upgrade hidden pages), and added a plain `hidden_derived_pages` receipt section naming each held page, stating that nobody can read them, and giving preview-first commands to delete each permanently or bring one back.
- Enforced `needs_rederive` hiding on additional read and model paths (`get_page` with `as_of`, `think` anchor hydration, dream patterns, concept synthesis, take proposals, atom extraction, and takes extraction) so hidden derived pages stay unreadable across owner reads, search, exports, `include_deleted`, and model steps.
- Added `gbrain repair hidden-derived-pages` with dry-run counts, preview-hash confirmation (`--apply --expect <hash>`), and explicit `--slug` selection to restore retention-hidden pages (or a single previewed explicit-purge-hidden page) while failing closed on bulk runs against explicit purges, compacted receipts, and durable purge tombstones.
