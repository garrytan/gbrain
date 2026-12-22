---
important: regression
---
<!-- behavior-change: spend_caps_restart_and_retry_13159 -->
**Spend caps no longer stop work that costs nothing. A restarted embedding backfill continues, and a capped model call survives a passing 429 or 503.**

### Fixed
- An `embed-backfill` whose worker restarted or crashed ran its next attempt under a $0 cap, embedded nothing and still completed, and three such stops a day turned automatic embedding off for 24 hours, also with a free local model. An attempt now holds the most its calls so far can cost, written before each call is sent, so a stopped worker no longer leaves its whole $10 job cap held. Reported by @DaCal90 (#13159).
- Recorded spend still counts against the job cap and the 24-hour cap after a restart, and a worker that lost its job can no longer spend beyond what was already counted.
- A free embedding model (local inference or a registered $0 rate) is never refused or stopped by a used-up backfill cap.
- A chat call under a spend cap makes up to two more attempts on the same model after a 429, a 5xx or a lost connection, waits as long as the provider asks (up to a minute) and reserves each attempt separately. Before, one refusal failed the call and the nightly atoms phase stopped after 1 of 12 transcripts. When the cap has no room for another attempt, the provider's error surfaces or a configured `chat_fallback_chain` takes over, as before.

### Notes
- A model whose price gbrain does not know keeps the old limits, because its calls may bill. Its backfill attempts hold their whole remaining cap, and its capped chat calls are not retried. Register its rate with `gbrain pricing set` to change that.
- A capped call is also not retried when gbrain cannot tell the most it may cost. That covers `claude-cli` models, `provider_chat_options` that may add input (such as OpenAI `instructions`) and history that names content the provider stores, as replies from OpenAI models do.
- A backfill attempt interrupted before this upgrade keeps its full hold, for 24 hours against the source and for good against that job, so a paid model can meet the old behavior once more.
