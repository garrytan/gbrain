---
important: data-loss
---
**A take added by `gbrain think --take` or `gbrain takes extract --from-pages` no longer overwrites a take stored only in the database, and an interrupted take-vector resize now finishes on the next schema run.**

### Fixed

- `gbrain think --take` and `gbrain takes extract --from-pages` number a new take past every take and fact row stored for the page, as `gbrain takes add` already did. Before, on a brain without managed writes, the new take could get the number of the take `consolidate` had promoted from your facts and replace its claim, kind and holder, while the facts stayed marked as consolidated into it. A `consolidate` run that overlaps such a write now waits for it and stores its take under the next number (#12365). With write-through off, `gbrain takes extract --from-pages` still stops with `take_row_collision` when a take stored only in the database has the next number, and writes nothing to that page.
- An edit saved to the page's file while a take is being added is kept.
- `gbrain think --take` without a source writes only to a page in the `default` source. Before, when the page existed only in another source, it could copy that page's takes into a new file in `default`; now it writes nothing and reports `page_not_found`.
- Removing a page's takes section and putting it back, however often, no longer deletes takes stored only in the database, such as the ones `consolidate` promoted from your facts.
- On a brain without managed writes, `consolidate` leaves a page alone while its takes section lists a take that is not stored yet, or has a row it cannot read. Before, it could give its take the number of a listed one, and the next sync replaced it. The dream report counts these pages and names the command that stores their takes ([details](docs/guides/memory-boundaries.md#takes-not-stored)).
- `consolidate` leaves facts unconsolidated when their page, or the take they belong to, was deleted while it ran, or when the facts moved to another page, instead of attaching them to a take that is gone or on the wrong page.
- Schema migrations 142 and 144 resize `takes.embedding` in one transaction, so an upgrade stopped partway keeps the old column, index and vectors. A brain whose upgrade stopped there on an earlier release, without the column or without its index, completes on the next `gbrain apply-migrations --yes` with every take kept, and `gbrain takes embed` computes the missing vectors again. Brains that already recorded migration 144 are not touched (#12857).
