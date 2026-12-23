---
bump: patch
---

**An embedding is paid for once, also when the provider returns something unusable or a run stops halfway.**

### Fixed
- When the embedding model answered with vectors that don't fit your brain, every page was sent twice and nothing was stored, in every run. In our test 12 pages with 84 chunks cost 96 paid requests. `gbrain embed`, sync, import and the background jobs now stop after the first one and tell you why (#12110).
- One vector with an invalid number made GBrain throw away the whole paid answer. Now only that chunk is left without a vector (#12110).
- A retry after a rate limit or an outage sent chunks again that already had an answer. It now sends only the ones that are missing. If the retries fail too, the vectors already paid for are saved, and the next run buys only the rest (#12110).

### To take advantage
- Nothing to do after upgrading. If `gbrain embed --stale` says `stopped: Embedding dim mismatch`, follow the command it prints.

<!-- behavior-change: embedding_paid_once_12110 -->

Contributed by @DaCal90.
