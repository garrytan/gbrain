---
kind: fix
---
Chat budget reservations and spend tracking now price 5-minute and 1-hour prompt-cache writes, cache reads, long-prompt tiers, and pricing.overrides identically across BudgetTracker and chat_usage_log. Cached calls that would exceed a cap at the cache-write rate now refuse before provider dispatch, and responses with missing token telemetry charge the held reservation ceiling on BudgetTracker while keeping cost_usd null in chat_usage_log.
