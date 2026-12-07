### Fixed
- With multi-user on, a repair whose page write loses to concurrent writers after its retries reports failed with the resume command, instead of skipped.
- A multi-user write that loses a page key to an older transaction waits for that key on its rerun, within the call or transaction deadline, or a 30-second fallback.
- A transaction remains rollback-only if its page-key change, read-only switch, or rollback panics while it holds its exclusive lock.
- Upgrade migration 355 repairs an unfinished persistence-effects index build. The fresh PGLite schema changes only its version stamp, not its DDL.

### Compatibility
- With multi-user off, the plain-conflict repair result keeps every JSON output byte from the pre-fix baseline. Tests compare the complete serialized result without removing output fields. PGLite and single-user Rust pass on both the baseline and the fixed revision.
