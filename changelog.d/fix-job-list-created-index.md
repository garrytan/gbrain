**Listing jobs stays fast as the job history grows.**

### Fixed
- `list_jobs` and `gbrain jobs list` read one page from a new index on `minion_jobs (created_at DESC, id DESC)` instead of scanning and sorting every job ever run. With a million finished jobs a page took 100 to 300 ms and now takes about a millisecond. The migration builds the index online on Postgres.
- The `list_jobs` cursor compares `(created_at, id)` directly, so a page deep in the history costs the same as the first one.
