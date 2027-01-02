**A sync right after a save no longer waits half a minute, and six tests stop failing by chance.**

### Fixed
- In a folder without GBrain's Git hook, a sync that started while a page was still being saved could stop with "partial" after about 20 seconds: committing an earlier page to Git took the running save for one that had been interrupted and waited 30 seconds. It now looks again after a quarter of a second. Nothing was lost in that case; the next sync finished the work (#15238, #15239).

### For contributors
- The memory test for syncing a large page measures what GBrain keeps, without WebAssembly memory, which only grows and at no fixed moment.
- The owner-only tests for iMessage sources run as three files with the same cases and checks, so none of them comes near the limit for one file.
- The tests for links with an invalid target, for facts whose page is gone and for connector keys on stdin no longer depend on which background job runs first or on how fast the machine is (#15222).
