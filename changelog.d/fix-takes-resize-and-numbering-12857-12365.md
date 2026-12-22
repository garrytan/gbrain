---
important: data-loss
---
**A take added by `gbrain think --take` or `gbrain takes extract --from-pages` no longer overwrites a take stored only in the database, and an interrupted take-vector resize now finishes on the next schema run.**

### Fixed

- `gbrain think --take` and `gbrain takes extract --from-pages` number a new take past every take and fact row stored for the page, as `gbrain takes add` already did. Before, on a brain without managed writes, the new take could get the number of the take `consolidate` had promoted from your facts and replace its claim, kind and holder, while the facts stayed marked as consolidated into it. With write-through off, the extraction run stopped with `take_row_collision` instead. A `consolidate` run that overlaps such a write now waits for it and stores its take under the next number (#12365).
- Schema migrations 142 and 144 resize `takes.embedding` in one transaction, so an upgrade stopped partway keeps the old column, index and vectors. A brain whose upgrade stopped there on an earlier release, without the column or without its index, completes on the next `gbrain apply-migrations --yes` with every take kept, and `gbrain takes embed` computes the missing vectors again. Brains that already recorded migration 144 are not touched (#12857).
