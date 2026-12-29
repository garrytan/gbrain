---
important: data-loss
---
**After a brain's folder is copied or moved, an older copy no longer puts its text over newer text.**

### Fixed
- `gbrain sources set-path` compares an older copy with what GBrain holds also when a link to the copy stands at the old place. Before, it took the copy over unchecked, and the next sync put its text over newer text (#7671).
- While another gbrain process works in the folder, `set-path` stops with `write_pending` and changes nothing, instead of taking the copy over without comparing it.
- After a writer transfer (`gbrain sources writer transfer`), only the folder the brain writes to now can save. Before, a transfer ended that rule, so a copy on a second computer that shares the database could save again and bring back older text.
- A checkout GBrain had cloned itself and you moved with `set-path` counts as yours, so GBrain no longer treats it as a clone it may replace.

Contributed by @DaCal90.
