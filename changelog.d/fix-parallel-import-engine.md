---
bump: patch
---

<!-- behavior-change: direct_address_needs_proof_13418 -->
<!-- public-surface: no-behavior-change: additive env.gbrain_direct_database_url diagnostic field in engine status --json (#13130) -->
**`gbrain import` and `gbrain sync` on a second Postgres brain write to that brain (#13418).**

### Fixed
- On a computer whose main brain is on Postgres, `gbrain import --workers` and `gbrain sync` on another Postgres brain could write its pages into the main brain. They now open their extra connections to the brain you named with `--brain`, `GBRAIN_BRAIN_ID` or a folder's `.gbrain-mount` file. `gbrain dream` and `gbrain autopilot --inline` use the same code and are fixed too.
- Before it writes anything, each of these connections checks that it reached the same database as the brain, and the command stops if it did not.
- If a brain's Postgres address leaves out its host, port, database or user name, GBrain now remembers the ones it reached first. Before, a `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` or `PGUSERNAME` that changed while GBrain was running could move it to another database when it reconnected, and it wrote there. A program that uses GBrain as a library now gets an error when it joins a main connection that leads to another database.
- `GBRAIN_DIRECT_DATABASE_URL` must lead to the same Postgres database as the brain. Otherwise `gbrain init`, `gbrain serve`, `gbrain doctor` and `gbrain engine status --probe` say so with `direct_database_mismatch`, and nothing is written over that connection. `gbrain config set database_url` warns when an old value is still set (#13130).
- GBrain also refuses a direct address that differs from the brain's own, set or worked out from a pooler address, when the database role may not run the checks that show it leads to the same database, for example because it may read neither `pg_locks` nor `pg_control_system()`. Let the role read `pg_locks`, or set `GBRAIN_DISABLE_DIRECT_POOL=1`.
- The guides now describe moving a Postgres brain to another server in one way (#13129).
- Pages that already went to the wrong brain stay there. See #13418.

### Known issues
- If your database administrator has blocked your role from reading both `pg_locks` and `pg_control_system()`, a first `gbrain sync` or a sync of more than 100 files stops before it imports any page (deletions and renames may already be saved in the right brain), and automatic sync keeps failing the same way. Add `--workers 1` to the command.
