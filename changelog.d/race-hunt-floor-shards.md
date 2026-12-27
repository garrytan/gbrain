**The nightly race hunt now runs every listed Postgres arm at the 3-iteration floor instead of leaving files out.**

### Fixed
- The race-hunt planner capped the 3-iteration floor at 56 shards of 36 minutes (2,016 shard-minutes). The 1,176 arms in `test/postgres-unit-arms.txt` now need 74 shards, so the nightly failed "race hunt over budget" and 48 files never ran (Test schedule run 52074879974). The cap is 96 shards (3,456 shard-minutes, 8 waves of 12), which covers the whole list at the floor with room to grow; files are still never dropped silently.
