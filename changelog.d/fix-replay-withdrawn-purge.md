---
important: data-loss
---
**A restore no longer deletes a page whose purge you took back with `gbrain pages unpurge`.**

### Fixed
- `gbrain pages unpurge` now also marks the purge as withdrawn in the purge record. Before, restoring a backup from before the purge deleted the page again. If you purged the page again later, the restore keeps it, closes its source and leaves the decision to you.
- `gbrain beliefs replay-purges --purge-mirror` also compares the original PostgreSQL database when the `config.json` next to the purge record names it and it can be reached.
- A purge taken back with an earlier version has no such mark. Take a new backup after upgrading, so a later restore doesn't need the older one.
