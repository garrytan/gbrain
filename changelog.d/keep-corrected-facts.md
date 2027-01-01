---
important: data-loss
---
**Restoring lost facts no longer brings back what you have corrected or removed since.**

<!-- behavior-change: generations_restore_keeps_corrections_14923 -->

### Fixed
- **`gbrain repair generations --since` leaves your corrections alone.** When a page's facts table had ended up inside a code block, the restore that doctor suggests added the lost facts back even if you had since corrected, struck out, ended, made private or deleted them, so the old version stood next to the new one. Now a fact comes back by default only when the page still has it in that block as it was. The others are listed as `ambiguous`, each with what happened to it, and come back only with `--include-ambiguous`. 0.60.896.0 and 0.60.897.0 bring such facts back; if you ran this restore there, look through the facts tables of the pages it named.

Contributed by @DaCal90
