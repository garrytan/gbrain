---
important: regression
---
**`gbrain sync` keeps working after a save on PGLite brains upgraded from an older version.**

### Fixed
- On a PGLite brain created before managed writing became the default, one `gbrain put` or `remember` made every later `gbrain sync` fail with `writer_coordinator_required`, so edits made by hand, adds, deletes and renames never reached the brain, and autopilot skipped the folder. Sync now runs there again, including on brains that are already stuck, with nothing to run or switch on. A save waits for a running sync and a sync waits for a running save, so neither overwrites the other. (#13375)
- `gbrain sources writer deactivate` works as printed right after a save: it first finishes the work that save left queued instead of refusing `writer_not_quiesced`.

### Added
- `gbrain doctor` reports `claimed_folder_sync`, which names each folder `gbrain sync` still refuses, why, and the command that releases it. The reasons are a claim made with `gbrain sources writer claim`, a different folder at the claimed path, another machine that owns it, or an older claim when nothing shows that a save made it.

A claim made with `gbrain sources writer claim` still stops sync until managed writing is turned on, as before. One exception applies to brains from an older version. If a save had already claimed the folder, that version kept no trace of your own claim, so sync runs there after the upgrade. Claim the folder again to keep sync out. Pages sync deletes under a claim made before the upgrade are not purged after 72 hours; `gbrain restore` brings them back until you run `gbrain pages purge-deleted`. Postgres brains are unchanged.
