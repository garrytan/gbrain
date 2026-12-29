---
important: security
---
**A deleted page comes back as closed as it was, and an answer made from a note you ordered purged stays hidden.**

<!-- behavior-change: deleted_pages_stay_closed -->

### Fixed
- When you lift or remove a folder rule, pages you deleted while it applied become private. `gbrain restore` and `gbrain pages kept restore` bring them back that way; open one with `gbrain put` or by editing its `visibility` and `readable_by`.
- `gbrain repair hidden-derived-pages` no longer brings back a page made from a note you ordered purged when that order was refused because the note was already in the trash or gone. `--slug` still brings it back.
- Pages that were restored before this version keep the readers they have now.

Contributed by @DaCal90.
