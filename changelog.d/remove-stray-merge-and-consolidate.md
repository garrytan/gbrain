---
important: data-loss
---
**Upkeep no longer deletes short notes or ends facts by itself.**

<!-- behavior-change: upkeep_keeps_notes_and_facts_13897 -->

### Fixed
- **A short note at the top of your folder stays where it is.** Upkeep used to look for one page whose name starts the same way, move the note's facts there and delete the note. With a note `alex` and a page `people/alex-example` about somebody else, the facts ended up on the wrong person. That happened without asking, also with `gbrain maintain --safe`.
- **A fact stays valid until you or your agent replaces it.** The nightly `consolidate` step grouped facts that sounded alike and ended all but the newest. If you then took the newest one back, no value was left (#13897).

### Removed
- **`gbrain dream --phase consolidate`** refuses and says so. The step also wrote takes from facts; that stops too. Remove the command from your schedule. The settings `cycle.consolidate.enabled` and `cycle.consolidate.cluster_threshold` do nothing now.
- Requests that an earlier version left waiting end without changing anything.

### What to do about earlier changes
- **A note that disappeared:** `gbrain restore <slug>` brings it back within 72 hours. Its facts stay on the page they were moved to, so check that page.
- **A fact that was ended:** `gbrain repair generations --kind consolidation --mode restore` lists them and reopens them after you agree. On a brain with coordinated writes it can't; save the fact again there.
- Notes, facts and takes that are already saved don't change with this version.

Reported by @DaCal90 (#13897).
