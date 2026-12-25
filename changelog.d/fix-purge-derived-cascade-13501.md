---
important: data-loss
---
**Keep standalone derived pages out of automatic retention purges, hold explicitly purge-hidden derived pages out of 72-hour auto-expiry with plain receipts, and add preview-first recovery via `gbrain repair hidden-derived-pages`.**

### Fixed
- Stopped automatic retention purges from cascading through or hiding standalone derived pages (dream patterns, people, companies, projects, notes, and saved answers) while continuing to hide atoms, chronicle events, synthesized concepts, and direct derived facts. The same goes for `gbrain pages purge-deleted --yes`: only `gbrain delete <slug> --purge` also hides the pages made from the one it purges, even when the nightly cleanup erased that page a moment earlier. A cleanup now leaves a deleted page alone while such a purge is waiting for it, so facts made from those pages are removed too.
- Kept explicit `delete_page --purge` hiding every page derived from the purged page while holding non-restatement derived pages out of automatic 72-hour retention expiry (including pre-upgrade hidden pages), and added a plain `hidden_derived_pages` receipt section naming each held page. Explicit `delete_page --purge` does not permanently delete those derived pages itself; the owner removes any derived page permanently with the separate preview-first command (`gbrain delete <slug> --purge --dry-run`, which prints the command to run) or restores a single page with `gbrain repair hidden-derived-pages`.
- Kept hidden derived pages unreadable across read, search, export, history, and model-processing paths.
- Added `gbrain repair hidden-derived-pages` with dry-run counts, preview-hash confirmation (`--apply --expect <hash>`), and explicit `--slug` selection to restore retention-hidden pages (or a single previewed explicit-purge-hidden page) while refusing bulk restores over explicit purges, compacted receipts, and durable purge tombstones.
