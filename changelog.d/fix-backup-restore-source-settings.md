---
important: security
---
<!-- behavior-change: backup_restore_source_settings -->
**A restored backup keeps each source's `owner_only` setting, and a new command checks brains restored by an earlier release.**

### Fixed
- `gbrain backup restore` keeps `owner_only` on every source it detaches, iMessage and Apple Contacts sources included, and keeps an `extract_atoms` opt-out. Releases up to v0.60.881.0 dropped both. The detached connector still stays off, on PGLite and on the Rust engine.

### Added
- `gbrain sources check-restored` says whether a brain was ever restored, which sources lost a setting, and how many pages that affects. It is read-only and prints no page content. Run it on the brain host after upgrading if the brain ever came from a gbrain backup, including one later moved to Postgres.
- `gbrain sources repair-restored` puts the lost settings back. It previews until you add `--apply`, reconnects nothing, and leaves alone anything you changed after the restore.

### Do this if you restored a backup
1. Upgrade, then run `gbrain sources check-restored`.
2. If it lists a source that lost a setting, give nobody more access to that brain until its ownership and permissions have been checked independently.
3. Preview with `gbrain sources repair-restored`, apply with `gbrain sources repair-restored --apply`, then run the check again.
