---
important: data-loss
---
**A restore now stops and asks you when something you purged may be back, and no longer deletes a page whose purge you took back with `gbrain pages unpurge`.**

### Fixed
- After a restore, GBrain can't tell whether the purge record is the newest one unless the original database is still there. If the record or the backup knows of any purge, the restore now asks you at a terminal whether you made a later one. Without your answer, every source stays closed to other connections until you run `gbrain beliefs open` (exit 19), and a Rust brain isn't restored at all (exit 3). Before, it said "complete as of" the record's date and opened everything.
- `gbrain pages unpurge` now also marks the purge as withdrawn in the purge record. Before, restoring a backup from before the purge deleted the page again. If you purged the page again later, the restore keeps it, closes its source and leaves the decision to you.
- `gbrain beliefs replay-purges --purge-mirror` also compares the original PostgreSQL database when the `config.json` next to the purge record names it and it can be reached.
- A purge taken back with an earlier version has no such mark. Take a new backup after upgrading, so a later restore doesn't need the older one.

<!-- behavior-change: restore_asks_about_purges -->
