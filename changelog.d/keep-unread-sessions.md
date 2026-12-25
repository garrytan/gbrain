**A saved session that gbrain hasn't read to the end is no longer deleted.**

<!-- behavior-change: unread_sessions_kept_13603 -->

### Fixed

- The cleanup at the end of a session deleted saved session files 90 days after they were written, although nothing had read them, for example while `facts.extraction_enabled` was `false`. With extraction off, a sweep also deleted files it had read only in part. Both now stay until they're read to the end. A file that was read is still deleted after `dream.synthesize.corpus_retention_days` (30 days). (#13603)
- A session file is no longer deleted when the record that says it was read is damaged, or when the session was resumed while the cleanup looked at it. (#13603)

One older rule stays: a session marked as read before v0.60.32.0 counts as read, although only its first 8,000 characters were.

If nothing reads your sessions, because extraction is off or no model is set up, the files add up. `gbrain doctor` (`memory_writeback`) says how many are waiting and in which folder, so you can delete the ones you don't need.
