---
important: data-loss
---
**A page whose purge you took back is no longer deleted again when you restore an older backup.**

<!-- behavior-change: taken_back_purge_stays_taken_back -->

### Fixed
- `gbrain pages unpurge` now also takes the purge back in the purge record. Before, a restore from a backup made before the purge deleted the page and its facts again. If you purged the same page once more afterwards, the restore still deletes it.
- For a purge you took back with an earlier version, run `gbrain pages unpurge <slug>` once more: it finds the purge in the record.
