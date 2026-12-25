**`gbrain waiting` now says how many mail threads were not read for promises. Before, it could say "You are clean" while a promise sat in one of them.**

### Fixed
- **`gbrain waiting` and `open_loops` answer `partial` while mail of the last 30 days was saved but not read for promises,** with the number of threads per source (`unread_mail`). That happens when a sync is stopped, the day's amount is used up, no chat model key is set, or the job dies. GBrain doesn't read that mail again by itself; it is saved, so your agent can read it and find what you promised. Reported by @DaCal90 (#13281).

### Things to watch
- **On a brain that syncs Gmail without a chat model key, `gbrain waiting` is now `partial`.** `gbrain config set loops.extraction_enabled false` ends that. A script that expects `complete` should read `unread_mail`.
- **Mail synced before this update counts only if a job for it was queued and did not finish.**

<!-- behavior-change: waiting_counts_unread_mail_13281 -->
