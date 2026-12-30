**On the opt-in Rust engine, asking for what is new finds the same pages as on PostgreSQL and PGLite, also those without a date.**

### Fixed
- `since` and `until` in `query`, `search` and `recall` left out every page that doesn't say its own date, so a new note without one was never "new". Such a page now counts by the day it was made, as on PostgreSQL and PGLite. A later change, by hand or by a nightly job, doesn't make it look new.
- In a list, pages about the days asked for still come first, then those that were only made then. Their rows say `effective_date_source: fallback`, and the count says how many there are.
- `created` in a page's fields, dates written as "March 5, 2026", 15.06.2024 or 2026/3/5, and the date in the name of a page under `daily/` and `meetings/` count as on the other engines. A copied page's plain date no longer moves to the day before in a time zone west of Greenwich.
- Nothing has to be converted: brains and copies that are there have what this needs. The days stay the same over `gbrain engine move` and `gbrain engine back`.
<!-- behavior-change: rust_since_finds_new_gbra2425 -->
