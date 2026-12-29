---
important: data-loss
---
**When two pages become one, everything that hung on the page that goes is on the page that stays.**

<!-- behavior-change: page_merge_keeps_everything_13495 -->

### Fixed
- Two pages that record one file were merged with their links and timeline only. Facts, predictions and their outcomes, open loops, saved versions, identities and other notes that only the database held stayed on the copy and went with it when the nightly cleanup erased it. They all move now, in the merge a sync does by itself, in `gbrain repair origin-twins` and in `gbrain repair legacy-twins`. (#13495)
- A file renamed in Git onto the name of a page that was already there kept only one of two facts with the same row number, brought back a forgotten fact, and dropped one of two observations with different words. Both facts stay now, and a forgotten one stays forgotten. (#13241)
- On a brain with managed writes, that same rename left everything on the old page, which looked like an ordinary deletion. It moves now, as it does on other brains. (#13241)
- A link between the two pages is kept.
- When the two pages of a rename on a brain with managed writes have different readers, nothing moves: the old page keeps its records, the cleanup leaves it alone, and the sync result, `gbrain sync status` and `gbrain doctor` name the pair. `gbrain repair legacy-twins` lists such a pair as `access_differs`.

Contributed by @DaCal90 (#13495).
