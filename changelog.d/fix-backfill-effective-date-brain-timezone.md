**`gbrain backfill effective_date` reads offset-less frontmatter times in `brain.timezone` and stores the instant, as import and `reindex-frontmatter` do.**

### Fixed
- The registered `effective_date` backfill (the command `extract timeline --from-meetings` names for undated meetings) computed the date without `brain.timezone` and wrote a bare `YYYY-MM-DD` into the `timestamptz` column, which reads it at the session's midnight; PGLite takes the session zone from the host. East of UTC every backfilled page moved to the day before, and a meeting already on the timeline came back with a twin row on that day. The backfill now reads the zone with import's `loadBrainTimeZone` and stores the computed instant, so a page gets the same `effective_date` on any host.
