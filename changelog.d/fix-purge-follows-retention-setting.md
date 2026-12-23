<!-- behavior-change: purge_deleted_follows_retention_setting -->
**`gbrain doctor` and `gbrain pages purge-deleted` now keep deleted pages as long as you asked.**

### Fixed
- **Pages you chose to keep longer were called overdue after 72 hours.** With `purge.retention_hours` set to more than 72, `gbrain doctor` still proposed `gbrain pages purge-deleted --yes`, and that command removed the pages for good. Doctor, `gbrain pages unsearchable` and `gbrain pages purge-deleted` now use your setting. The `purge_deleted_pages` operation does too. When gbrain refuses to purge a page that shares its file with another page, its answer no longer names a command that purges the whole brain after 72 hours. `--older-than` still sets another age for one run. `gbrain config set purge.retention_hours` refuses more than 58,000,000 hours, because no purge can work with a date that far back. Reported by @DaCal90 (#14116).
