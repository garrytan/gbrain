---
important: security
---
**An answer made from a note you ordered purged stays hidden, and lifting a folder rule tells you about the deleted pages in it.**

<!-- behavior-change: deleted_pages_stay_closed -->

### Fixed
- `gbrain access apply` counts deleted pages when a change opens a folder, and says how many there are. If you restore one after that, it is as open as the rest of the folder; to keep one closed, set `visibility: private` or `readable_by` on it.
- `gbrain repair hidden-derived-pages` no longer brings back a page made from a note you ordered purged when that order was refused because the note was already in the trash or gone. `--slug` still brings it back.

Contributed by @DaCal90.
