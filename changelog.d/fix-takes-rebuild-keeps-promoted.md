---
important: data-loss
---
**`gbrain takes rebuild` no longer deletes takes that `consolidate` promoted from your facts.**

### Fixed

- `gbrain takes rebuild <slug>` and the v0.28 takes backfill delete a stored take only when the page's takes section once listed it. Before, they deleted every stored take the section did not list, including the ones `consolidate` stores only in the database, and left the facts behind them marked as consolidated into a missing take, so the take was never created again (#13212).
- A take you remove from the section, or a section you empty, is still removed from the index when the page's records show that the section listed it. [Takes a rebuild keeps](docs/guides/memory-boundaries.md#takes-rebuild-kept) names the exceptions and how to remove such a take.
- When a row in the section has the number of a take that is stored only in the database, the row gets the number and the stored take moves to a free one with its grade and its facts. Before, the row replaced the stored take.
- A take that `consolidate` stores while its page is being rebuilt is no longer overwritten by the rebuild.
- A page with one takes section in its body and another in its timeline keeps the takes of both. Before, a rebuild read only the first section and deleted the takes of the second.
- A take added to a page while a rebuild is reading it is kept, and a page that gets another page's name or history through a rename no longer loses takes because that page once listed them.
- `gbrain takes rebuild` and the backfill say how many takes they kept that the section does not list, and name the old and new number of each one they renumbered. A note or a command that still has the old number now means the section's row.

<!-- behavior-change: takes_rebuild_keeps_unlisted_13212 -->
