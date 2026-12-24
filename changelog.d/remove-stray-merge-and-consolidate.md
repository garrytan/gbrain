---
important: data-loss
---
**Upkeep no longer deletes short notes or ends facts by itself.**

<!-- behavior-change: upkeep_keeps_notes_and_facts_13897 -->

### Fixed
- **A short note at the top of your folder stays where it is.** Upkeep used to look for one page whose name starts the same way, move the note's facts there and delete the note. With a note `alex` and a page `people/alex-example` about somebody else, the facts ended up on the wrong person. That happened without asking, also with `gbrain maintain --safe`.
- **A fact stays valid until you or your agent replaces it.** The nightly `consolidate` step grouped facts that sounded alike and ended all but the newest. If you then took the newest one back, no value was left (#13897).
- **`gbrain repair generations --kind consolidation --mode restore` leaves a fact closed that you purged or took back.** It used to open a purged fact again when the purge came from another page. A group with such a fact is listed as refused and stays as it is.

### Removed
- **`gbrain dream --phase consolidate`** refuses and says so. The step also wrote takes from facts; that stops too. Remove the command from your schedule. The settings `cycle.consolidate.enabled` and `cycle.consolidate.cluster_threshold` do nothing now.
- A `consolidate` request that an earlier version left waiting ends without changing anything, and so does a note merge or its delete. An older gbrain that is still running keeps doing both, so restart every gbrain process on the brain after the upgrade.

### What to do about earlier changes
- **A note that disappeared:** `gbrain get <slug> --include-deleted` shows it for 72 hours, and `gbrain restore <slug> --force` brings it back. Its facts are then on both pages, so check both, also for facts you had taken back since.
- **A fact that was ended** is still saved. `gbrain recall <page> --include-expired --json` shows it with its end date (`valid_until`). If it's still true, save it again.
- Notes, facts and takes that are already saved don't change with this version.

Reported by @DaCal90 (#13897).
