**Short calendar entries reach your timeline, entries dated in the future no longer upset "what matters lately", and going back to an older page keeps every timeline line.**

### Fixed
- A calendar entry with a title, a start and an end becomes an event once it's over, however short its text is. Entries skipped earlier come in with `gbrain chronicle-backfill` and cost nothing (#14717).
- After you set a higher `chronicle.max_events_per_page`, `gbrain chronicle-backfill` asks again about the meetings that had more events than the old limit let through (#14952).
- A page dated in the future counts as one of today when recent pages are ranked. Before, it could outrank everything, sink below everything or stop the answer. Contributed by @Barack-zero-to-one (#14926).
- `gbrain revert` keeps timeline lines that begin with "Referenced in [", and their links (#14747).
