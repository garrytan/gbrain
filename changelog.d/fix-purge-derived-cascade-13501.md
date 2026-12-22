---
important: data-loss
---
**Stop automatic and explicit purges from hiding unrelated derived pages and add preview-first recovery via `gbrain repair hidden-derived-pages`.**

### Fixed
- Narrowed `patternsPageDerivation` so new dream pattern pages record `derivation_inputs` only for reflections they cite while keeping conservative prompt-level trust.
- Stopped automatic retention purge from cascading through or hiding standalone pages (dream patterns, people, companies, projects, notes, and saved answers) while continuing to hide atoms, chronicle events, synthesized concepts, and direct derived facts.
- Added a fail-closed content and reference filter for explicit `delete_page --purge` so multi-input pages stay live when they cite other live inputs and contain no links, slugs, aliases, titles, claims, quotes, or content from the purged page, while any page citing or carrying purged text still goes away.
- Extended automatic 72-hour retention holds to keep already-hidden non-restatement pages out of permanent expiry until reviewed or restored.
- Added `gbrain repair hidden-derived-pages` with dry-run counts and preview-hash confirmation (`--apply --expect <hash>`) to restore wrongly-hidden pages and their own non-purged facts without resurfacing explicitly purged content.
