---
important: regression
---
<!-- behavior-change: spend_caps_restart_and_retry_13159 -->
**Spend caps no longer stop work that costs nothing. A restarted embedding backfill continues, and a capped model call survives a passing 429 or 503.**

### Fixed
- An `embed-backfill` whose worker restarted or crashed ran its next attempt under a $0 cap, embedded nothing and still completed, and three such stops a day turned automatic embedding off for 24 hours, also with a free local model. An attempt now holds the most its calls so far can cost, written before each call is sent, so a stopped worker no longer leaves its whole $10 job cap held. Reported by @DaCal90 (#13159).
- Recorded spend still counts against the job cap and the 24-hour cap after a restart, and a worker that lost its job can no longer spend beyond what was already counted.
- A free embedding model (local inference or a registered $0 rate) is never refused or stopped by a used-up backfill cap.
- A chat call under a spend cap is sent up to two more times on the same model after a 429, a 503 or a 529, waiting as long as the provider asks (up to a minute). Providers do not bill a request they refuse, so the call bills no more than if it had been answered at once. The cap still counts each refused attempt at its reservation, and when it has no room for another one, the provider's error surfaces. Before, one refusal failed the call and the nightly atoms phase stopped after 1 of 12 transcripts.

### Notes
- A model whose price gbrain does not know keeps the old limits, because its calls may bill. Its backfill attempts hold their whole remaining cap, and its capped chat calls are not retried. Register its rate with `gbrain pricing set` to change that.
- A capped call that fails with a 500, a 504 or a lost connection is still not sent again, because it may have billed. In either case a configured `chat_fallback_chain` takes over as before.
- A backfill attempt interrupted before this upgrade keeps its full hold, for 24 hours against the source and for good against that job, so a paid model can meet the old behavior once more.
