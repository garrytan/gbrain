---
important: data-loss
---
**Saving, syncing or rebuilding a page no longer deletes or overwrites takes that `consolidate` promoted from your facts.**

### Fixed

- `gbrain takes rebuild <slug>` and the v0.28 takes backfill delete a stored take only when the page's takes section once listed it. Before, they deleted every stored take the section did not list, including the ones `consolidate` stores only in the database, and left the facts behind them marked as consolidated into a missing take, so the take was never created again (#13212).
- A take you remove from the section, or a section you empty, is still removed from the index when the page's records show that the section listed it. [Takes a rebuild keeps](docs/guides/memory-boundaries.md#takes-rebuild-kept) names the exceptions and how to remove such a take.
- When a row in the section has the number of a different take that is stored only in the database, both stay. The rest of the page is saved, the row is not stored, and your file is not changed. The save, `gbrain sync` and `gbrain takes rebuild` name the row with a free number for it, and the new `gbrain doctor` check `takes_not_stored` lists it until you renumber it or take it out ([what to do](docs/guides/memory-boundaries.md#takes-not-stored)). Before, the row replaced the stored take, also when you only changed the page's prose (#13283).
- Taking a row out of the section no longer deletes a different stored take that has the row's number. The save says it was kept (#13283).
- `gbrain takes update`, `resolve`, `supersede` and `remove` refuse a row whose number belongs to a different stored take, instead of changing that take (#13283).
- Automatic grading grades only the take it judged. Before, a take that got the judged take's number meanwhile could receive its grade, and so could a take whose kind or holder was changed while it was judged. Such a take is judged again on the next run.
- A page quarantined while its takes are being rebuilt keeps its takes.
- A take that `consolidate` stores while its page is being rebuilt is no longer overwritten by the rebuild.
- A page with one takes section in its body and another in its timeline keeps the takes of both. Before, a rebuild read only the first section and deleted the takes of the second. A number that both sections use stores no row until one is renumbered, also when one of them only reserves it for a removed take.
- A take added to a page while a rebuild is reading it is kept, and a page that gets another page's name or history through a rename no longer loses takes because that page once listed them. The same goes for a page that `gbrain repair moved-pages` folds an old page into.
- `gbrain takes rebuild` and the backfill say how many takes they kept that the section does not list.

<!-- behavior-change: takes_rebuild_keeps_unlisted_13212 -->
