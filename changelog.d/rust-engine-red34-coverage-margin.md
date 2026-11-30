**Mention coverage no longer misses a page that was saved while a sweep was counting.**

### Fixed
- `gbrain` mention coverage (the pending-page count in entity reads and status) is the count a sweep saved plus the pages saved since the count time. The sweep saved the time of its status write, not the time of its count, so a page saved between the two was in neither number, and coverage could read `complete` while a page was still unscanned. The same gap sat in the one-time recount of a status row counted by another release. A page whose save began shortly before the count and finished after it was missed the same way, because its time is the time its save began.
- The saved count time is now the count's own statement time less 10 minutes (`MENTION_COUNT_MARGIN_SECONDS`, and `MENTION_COUNT_MARGIN_US` on the Rust store). A page saved in that window is added by coverage, on PGLite, Postgres and the Rust store alike.
- The Rust store gains `countPagesDueForMentionsAt`, which returns the count with the clock reading taken with it; the status write and the recount take it as `countedAt`.

### Changed
- A page that needs scanning and was saved in the 10 minutes before a count is now counted twice in coverage: once in the saved count and once as saved since the count time. Coverage can read high by those pages, never low, until the next sweep scans them.
- A page whose save began more than 10 minutes before the count is still not added by coverage. The next sweep counts every page that needs scanning, whatever its save time, and finds it. Sweeps run in the autopilot cycle, after a sync and with `gbrain extract --stale`.
