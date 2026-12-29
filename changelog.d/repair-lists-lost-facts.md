---
important: data-loss
---
**The restore for lost facts finds the ones a later change hid, and leaves alone what you removed yourself.**

### Fixed
- `gbrain repair generations --since`, the command doctor prints, missed a page that had lost its facts to a code block when its facts table changed again afterwards. Those facts are listed and come back now. If an earlier preview was empty, run it once more.
- The same command brought back rows that somebody had taken off a table on purpose, a fact whose double was struck out, and a quoted example. It now lists them as `ambiguous`, with when and how they ended, and restores them only with `--include-ambiguous`. Doctor says how many there are. Reported in #14750. Contributed by @DaCal90.

<!-- behavior-change: generations_restore_lost_to_code_14750 -->
