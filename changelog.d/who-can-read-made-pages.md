---
important: security
---
**`gbrain access who-can-read` names who reads a page that was made from other pages, and such a page goes by all of them, not only by the last step.**

<!-- behavior-change: page_goes_by_all_it_was_made_from -->

### Fixed
- `gbrain access who-can-read` says who really reads an atom, an event, a concept or a page with `derived_from`: it asks with each member's own rights, also with `gbrain access members-read-lineage` or the owner's opt-in turned on, and says when the page is private because of a page it was made from. Before, it said that everybody who may read the source reads it.
- Who reads a page that was made from others is worked out over every step: a summary of a summary is for those who read the first page, and opens again with it. That holds on PGLite and Postgres, for pages that are there already, and nothing needs to be saved again. Pages that name each other are no problem. To share a summary, take the closed page out of its `derived_from`.
- Migration v371 adds four database functions and replaces two. It changes no table, row or index. An earlier version of GBrain works on the same database.

Part of it reported by @DaCal90.
