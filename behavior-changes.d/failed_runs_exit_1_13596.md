---
kind: fix
---
gbrain extract --stale, gbrain extract all and gbrain integrity auto now end with exit code 1 when their work did not get done: when extraction of a source was stopped because of errors, or when an integrity lookup or save failed. Until now they ended with 0, so a scheduled run looked fine. The background jobs embed-backfill, integrity and integrity-auto are marked as failed in the same cases. A single page that could not be extracted still ends with 0 and is named. If a script of yours checks these exit codes, look at the pages it names and run the command again.
