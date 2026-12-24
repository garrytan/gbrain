**A PGLite backup made by an older GBrain restores again.**

### Fixed
- `gbrain backup restore` failed on every PGLite backup made before 0.60.417.0, with `column "claim_owner" of relation "persistence_effects" does not exist`. It also failed when a page had been purged after such a backup was made. The restore now upgrades its own copy to the current database schema first, then stops unfinished work and repeats later purges as before. The archive and the original brain are not changed.
- If such a restore failed for you, run it again with the same archive and a new `--into` folder.

<!-- behavior-change: restore_older_pglite_backups_gst6625 -->
