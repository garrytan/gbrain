**A brain on the opt-in Rust engine now backs itself up once a day, and a restore on another machine brings everything back.**

### Added
- With `"engine": "rust-next"`, `gbrain autopilot` saves the whole brain once a day to a folder beside it and keeps the last seven: every page with its history, private pages, facts, chats, who is in, embeddings and the commits of its repositories. The brain stays in use meanwhile, and after the first time only what is new takes room. `gbrain engine backup` makes one now, `gbrain config set backup.folder <folder>` puts them on another disk, and `gbrain config set backup.daily false` turns the daily one off.
- `gbrain engine restore <folder> --from <folder of backups>` makes the brain again on an empty machine. With `--replace` it goes in the place of the one that is there, and what was purged, forgotten or made private since the backup stays so. Rights are as they were when the backup was made.
- `gbrain doctor` says how old the newest backup is, where it is, and whether a lost disk would take it along.

### Changed
- `gbrain-engine backup` takes every brain, also one that was copied or moved from Postgres, and writes to a folder of backups. If you give it the file of an earlier version, it still writes that kind.

How it works and what isn't in it: [back up a brain on the Rust engine](docs/guides/rust-engine-backups.md). Nothing changes for PGLite and Postgres brains.

<!-- behavior-change: rust_daily_backup_gbra2387 -->
