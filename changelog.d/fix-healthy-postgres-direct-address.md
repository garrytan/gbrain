**A healthy Postgres brain is no longer reported or refused as broken because of the direct database address.**

### Fixed
- `gbrain doctor` no longer reports a healthy Postgres brain as unchecked when its direct address is only in `~/.gbrain/env`. Doctor still warns that it could not verify the address, but the brain keeps its score, and `gbrain doctor --alert --tier standard` no longer exits 18. A database that cannot be reached is still reported as unknown (#13330).
- A Postgres brain added with `gbrain mounts add` no longer uses `GBRAIN_DIRECT_DATABASE_URL`, which is the host brain's direct address. With that address set, `gbrain --brain <id> serve`, doctor and `gbrain engine status --probe` refused the mounted brain with `direct_database_mismatch`. The check still stops a host brain whose direct address reaches another database (#13330).
- Parallel `gbrain sync` and `gbrain import --workers` on a brain added with `gbrain mounts add` write to that brain's own Postgres database. Their workers used to connect to the host brain and could write the pages there (#13418).
