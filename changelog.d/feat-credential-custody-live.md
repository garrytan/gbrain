**When a key file changes, gbrain stores the new one by itself and keeps the one before.**

### Added
- `gbrain custody reload` reads each file that you stored with `--source` and encrypts its new bytes. The file itself is never changed. An older version goes only when a backup that you proved holds it. Otherwise nothing is dropped, and the command prints what to do.
- gbrain's maintenance pass does the same on a machine that has encrypted credentials, and uploads the backup when storage is set up. `gbrain custody auto-backup off` stops the uploads.

### Changed
- `gbrain custody backup` stores changed files first. When a file can't be stored yet, the backup carries its newest bytes anyway. A file that is damaged or open to others is left out and named.
- `gbrain custody status`, `list` and `doctor` say when a file is newer than its encrypted copy. That credential doesn't count as protected until it is stored.

<!-- behavior-change: custody_follows_files -->
