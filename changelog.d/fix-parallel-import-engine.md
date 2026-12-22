---
bump: patch
---

**`gbrain import` and `gbrain sync` on a second Postgres brain write to that brain (#13418).**

### Fixed
- On a computer whose main brain is on Postgres, `gbrain import --workers` and `gbrain sync` on another Postgres brain could write its pages into the main brain. They now open their extra connections to the brain you named with `--brain`, `GBRAIN_BRAIN_ID` or a folder's `.gbrain-mount` file. `gbrain dream` and `gbrain autopilot --inline` use the same code and are fixed too.
- Before it writes anything, each of these connections checks that it reached the same database as the brain, and the command stops if it did not.
- If a brain's Postgres address leaves out its host, port, database or user name, GBrain now remembers the ones it reached first. Before, a `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` or `PGUSERNAME` that changed while GBrain was running could move it to another database when it reconnected, and it wrote there. A program that uses GBrain as a library now gets an error when it joins a main connection that leads to another database.
- Pages that already went to the wrong brain stay there. See #13418.

### Known issues
- If your database administrator has blocked your role from reading both `pg_locks` and `pg_control_system()`, a first `gbrain sync` or a sync of more than 100 files stops before it writes anything, and automatic sync keeps failing the same way. Add `--workers 1` to the command.
