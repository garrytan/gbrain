---
important: data-loss
---
**A take added by `gbrain think --take` or `gbrain takes extract --from-pages` no longer overwrites a take stored only in the database, and an interrupted take-vector resize now finishes on the next schema run.**

### Fixed

- `gbrain think --take` and `gbrain takes extract --from-pages` number a new take past every take and fact row stored for the page, as `gbrain takes add` already did. Before, on a brain without managed writes, the new take could get the number of the take `consolidate` had promoted from your facts and replace its claim, kind and holder, while the facts stayed marked as consolidated into it. With write-through off, the extraction run stopped with `take_row_collision` instead. A `consolidate` run that overlaps such a write now waits for it and stores its take under the next number (#12365).
- An edit saved to the page's file while a take is being added is kept.
- `gbrain think --take` without a source writes only to a page in the `default` source. Before, when the page existed only in another source, it could copy that page's takes into a new file in `default`; now it writes nothing and reports `page_not_found`.
- Restoring a page's takes section no longer deletes a take `consolidate` stored after the section was dropped.
- With write-through off, `gbrain takes extract --from-pages` numbers its takes again when `consolidate` took one of the numbers meanwhile, instead of stopping with `take_row_collision`. A page whose numbers are taken on every try, or where a stored take already has the number of another take in the page's takes section, is skipped and named, and the run goes on.
- `consolidate` numbers a new take past the takes section of its page too, so a section that was imported before its takes were stored no longer shares numbers with it.
- `consolidate` leaves facts unconsolidated when their page was deleted while it ran, instead of attaching them to a take on the deleted page.
- Schema migrations 142 and 144 resize `takes.embedding` in one transaction, so an upgrade stopped partway keeps the old column, index and vectors. A brain whose upgrade stopped there on an earlier release, without the column or without its index, completes on the next `gbrain apply-migrations --yes` with every take kept, and `gbrain takes embed` computes the missing vectors again. Brains that already recorded migration 144 are not touched (#12857).
