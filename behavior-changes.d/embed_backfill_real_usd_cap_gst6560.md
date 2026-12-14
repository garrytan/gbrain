---
kind: fix
---
Automatic Postgres embed-backfill submissions now enforce embed.backfill_max_usd_per_source_24h in real USD across a rolling 24-hour charge-time window under a per-source transaction lock instead of counting job rows. Spend-capped outcomes report settled spend, active reservations, and interrupted unknown-cost holds separately alongside the next recheck time and read-only inspection command, and worker execution rechecks live headroom before calling the embedding provider.
