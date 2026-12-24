---
kind: fix
---
Purging a page no longer removes older facts that GBrain knows only by that page's name if a page left the name by a rename after those facts were written, because they may belong to the renamed page. Before, the renamed page's facts were deleted with the next page at its old name. When some of them did come from the purged page (for example a file that was renamed, deleted, and added again under its first name), they stay active: gbrain repair purged-page-facts lists them, and with --include-ambiguous it retires the ones you approve. Facts written after the rename are purged as before.
