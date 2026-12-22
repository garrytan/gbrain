---
important: data-loss
---
**On Postgres, a dropped database connection no longer costs an accepted write or a page's embeddings, and long-running servers stop growing with every search, `remember`, dated link read and failed reconnect.**

### Fixed
- An accepted write whose connection drops is queued again and committed later whatever code reports the drop. Aborted sockets, closed pipes, destroyed or retired connections, connect timeouts, a local server's missing socket and temporary name-lookup failures used to end it as `storage_error` for good (#12168).
- A database drop before the embedding provider is called no longer spends one of the five attempts, so repeated drops during a failover cannot leave a page without embeddings. The attempt is still counted when a large page's reserved spend may still be held, and failures after a call was sent are always counted, so spending stays bounded (#12167). A large page whose connection drops between two embedding requests is retried too, instead of ending as `embedding_budget_refused`. The batch it was sending is booked against `embed.max_usd_per_page`, so a retry cannot spend past the cap.
- The one-time cleanup that gives back space reserved by old write receipts now visits every receipt. It sorted numbers as text, skipped about a fifth of the journal and marked itself done; every brain runs it once more after upgrading (#12181). `gbrain reindex --multimodal` had the same ordering bug and skipped chunks within a run.
- `remember` and `get_links`, `get_backlinks` and graph reads with `as_of` or `during` no longer leave a new prepared statement behind for each embedding or date, which grew the memory of both `gbrain serve` and Postgres (#12211, #12516).
- Searches no longer leave a new prepared statement behind for each result set, the largest part of that growth on a busy `gbrain serve` (#12161).
- A server that cannot reach its database no longer keeps every connection attempt's engine in memory (#12783).
