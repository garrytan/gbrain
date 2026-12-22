---
important: data-loss
---
**`gbrain takes rebuild` no longer deletes takes that `consolidate` promoted from your facts.**

### Fixed

- `gbrain takes rebuild <slug>` and the v0.28 takes backfill delete a stored take only when the page's takes section once listed it. Before, they deleted every stored take the section did not list, including the ones `consolidate` stores only in the database, and left the facts behind them marked as consolidated into a missing take, so the take was never created again (#13212).
- A take you remove from the section, or a section you empty, is still removed from the index when the page's records show that the section listed it. [Takes a rebuild keeps](docs/guides/memory-boundaries.md#takes-rebuild-kept) names the exceptions and how to remove such a take.
- When a row in the section has the number of a take that is stored only in the database, the stored take is kept and a `TAKES_ROW_NUM_TAKEN` warning names the row, so you can give it another number. Before, the row replaced the stored take.
- `gbrain takes rebuild` says how many takes it kept that the section does not list.

<!-- behavior-change: takes_rebuild_keeps_unlisted_13212 -->
