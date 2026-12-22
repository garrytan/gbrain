---
important: data-loss
---
**Stop automatic and explicit purges from hiding unrelated derived pages and add preview-first recovery via `gbrain repair hidden-derived-pages`.**

### Fixed
- Stopped automatic retention purge from cascading through or hiding standalone pages (dream patterns, people, companies, projects, notes, and saved answers) while continuing to hide atoms, chronicle events, synthesized concepts, and direct derived facts.
- Added a fail-closed content and reference filter for explicit `delete_page --purge` covering current bodies, retained `page_versions`, Unicode and non-Latin text, links, slugs, aliases, titles, claims, and same-depth sibling cascades with keyset-paginated walks so multi-input pages stay live only when they cite other live inputs and carry no purged material.
- Extended automatic 72-hour retention holds to keep already-hidden non-restatement pages out of permanent expiry until reviewed or restored, while letting newly hidden explicit-purge copies expire on schedule.
- Added `gbrain repair hidden-derived-pages` with dry-run counts and preview-hash confirmation (`--apply --expect <hash>`) to restore retention-hidden pages and their own purge-expired non-superseded facts while failing closed on explicit purges, compacted receipts, and durable purge tombstones.
