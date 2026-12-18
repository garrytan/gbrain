**`gbrain sources writer status` stays fast as the write journal grows.**

### Fixed
- Writer status counted unfinished requests by aggregating every request of each worktree, and found blocked requests and recent failures by scanning the whole journal. With a million finished requests a call took 850 ms; it now takes a few milliseconds. The migration adds three partial indexes on `persistence_requests`, built online on Postgres.
