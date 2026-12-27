---
kind: fix
---
On a managed brain, the conversation archive now preserves the last confirmed ledger hash and message ids alongside pending write-coordinator receipts and applies its never-shrink guard to committed, in-flight, and partially committed pending receipts (including legacy persisted pending rows without a top-level hash). When a coordinator write publishes after a run or maintenance pass stops waiting and the harness drops earlier messages before the next run, the archive keeps the published day page instead of overwriting it, promotes the committed receipt, and releases any open-day embedding hold when the day is closed or quiet; failed or cancelled receipts clear cleanly without blocking future writes.
