---
kind: fix
---
gbrain embed --stale now exits 1 instead of 0 when another embedding run holds the source, because it embedded nothing. With --json the result carries lock_skipped true; run the same command again when the other run has finished. A run stopped by its time limit now goes on after the last page it tried and comes back to the failed pages later, instead of starting at the first waiting page.
