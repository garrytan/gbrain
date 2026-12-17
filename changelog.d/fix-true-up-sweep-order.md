**The receipt reservation sweep no longer skips part of the write journal.**

### Fixed
- The one-time pass that shrinks the reservations of receipts compacted by older releases ordered its window by the request sequence as text, so its cursor jumped over requests it had never read and about a fifth of the journal was never trued up. It now walks the sequence index in numeric order, which also takes a maintenance pass on a large journal from hundreds of milliseconds to tens.
- The pass runs once more after the upgrade, from the start and under a new cursor key, so receipts an earlier run skipped give back their reservation. Receipts already trued up are left as they are.
