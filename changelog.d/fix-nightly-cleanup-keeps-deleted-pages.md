---
important: data-loss
---
**The nightly cleanup no longer deletes pages or archived sources for good.**

<!-- behavior-change: deleted_pages_stay_stored -->

### Changed
- A deleted page and an archived source now stay stored, hidden from everyone else, until you delete them for good. Before, the nightly run removed them 72 hours after the deletion, and only a backup or Git could bring them back (#13875). `gbrain restore <slug>` and `gbrain sources restore <id>` now work at any time.
- **If you counted on deleted pages disappearing after 72 hours,** run `gbrain pages purge-deleted` for pages and `gbrain sources purge <id>` for an archived source. Neither deletes anything before you confirm. `gbrain delete <slug> --purge` still removes one page at once.
- The nightly run says how many deleted pages and archived sources it kept and how to remove them. `gbrain delete` says how many pages gbrain made from the deleted one. They stay until you delete it for good, and the answer gives the command.
- If a deleted page was private or limited to some readers, the nightly run later closes the pages gbrain made from it to others too. Restoring the page opens them again.
- Other people and connected agents can still ask for a deleted page only for as long as before, 72 hours unless you changed `purge.retention_hours`. They no longer see open loops from a deleted page.
- A new page saved under a deleted page's name starts without the old page's takes. They come back if you go back to the old version.

### Fixed
- A purge you order also keeps what was made from a page limited to some readers closed to others.

Imports can still delete pages they made themselves when the original is gone.

Reported by @DaCal90.
