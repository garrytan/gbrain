**A PGLite backup made by an older GBrain restores again.**

### Fixed
- `gbrain backup restore` failed on every PGLite backup made before 0.60.417.0, with `column "claim_owner" of relation "persistence_effects" does not exist`, and on one made as the first command after an update from there. The restore now upgrades its own copy to the current database schema first, then stops unfinished work as before. The archive and the original brain are not changed. Tried with brains made by v0.49.0.0, v0.59.20.0 and v0.60.416.0. Contributed by @DaCal90
- What you purged since such a backup stays purged, also when the backup is from before GBrain gave its sources an identity of their own.
- If a backup's database can't be upgraded, the restore publishes nothing and names the version that can restore it (`backup_schema_upgrade_failed`).
- If such a restore failed for you, run it again with the same archive and a new `--into` folder.

<!-- behavior-change: restore_older_pglite_backups_gst6625 -->
