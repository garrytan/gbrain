---
kind: fix
---
An amount GBrain cannot read after --max-usd or --max-cost (1,50 or $1 or 0) now stops gbrain embed, reindex, book-mirror, jobs submit and features with exit 2 instead of running under 1.5 times the estimate. A standing approval in consent.preapprove.paid.max_usd_per_run covers only runs whose cost is known, so a run with an unknown cost asks (exit 3). A yes is now enough for gbrain migrate embeddings, gbrain embed --held --source <id> and gbrain onboard --auto; --max-cost-usd and --max-usd still work as before.
