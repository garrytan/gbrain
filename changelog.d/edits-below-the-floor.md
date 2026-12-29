---
important: security
---
**A connection that may only read trusted pages gets no text of the others back from an edit.**

<!-- behavior-change: edits_keep_to_the_read_floor -->

### Fixed
- `edit_page` follows the limit set with `gbrain auth create --min-trust` or `trust.read_policy filter`, as `get_page` does. On a page below it, adding to a section still works; the answer says `diff_withheld: true` and shows nothing of the page. Other edits answer `page_not_found`. A page that still reads as the connection itself saved it is edited as before. Contributed by @DaCal90.
- `context_pack` opens with the always-loaded pages of `default` only for a connection that reads `default`.
- `get_ingest_log` keeps the text after a lone ` / ` in a row's origin.
