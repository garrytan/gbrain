---
important: data-loss
---
**Restoring a lost fact no longer ends facts on other pages.**

<!-- behavior-change: generations_restore_only_lost_14574 -->

### Fixed
- `gbrain doctor` prints a command that brings back facts and takes an edit removed (`gbrain repair generations --since ...`). It also undid the last table change of every other page in that period, so facts saved there ended, and a second run undid the restore again. It now brings back only the rows that were lost, ends none, and a second run finds nothing.
- A fact saved with `remember` between two edits also comes back when a later edit loses it. Before, the restore could not find it.
- The preview names the facts and takes that come back and the ones that would end, not only how many.
- A fact you reworded keeps its new words and is counted apart. GBrain can't tell a fact you deleted on purpose from one that got lost, so read the names before you apply. `--since 30d --key page:<slug>` restores the lost rows of one page.
- For atoms, synthesis pages, events and extracted facts, `--since` lists only what lost something and skips what a restore already answered.
- `gbrain doctor` prints one restore command for each kind of memory that lost something, not only the first.
- `--key`, `--generation` and `--run` without `--since` still undo a page's last change whole, and the preview now says what that ends.
- **If you ran the old command:** facts it ended show up in the new preview of `gbrain repair generations --kind fact_fence --mode restore --since 30d`, as long as the page's facts table has not changed since.

Reported by @DaCal90.
