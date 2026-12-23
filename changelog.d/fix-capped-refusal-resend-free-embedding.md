---
important: regression
---
<!-- behavior-change: spend_cap_refusals_and_free_models_13159 -->
**Spend caps no longer stop work that costs nothing. A capped model call survives a passing 429 or 503, and a free embedding model keeps embedding after restarts.**

### Fixed
- A chat call under a spend cap is sent again after a 429, a 503 or a 529, as often as without a cap. Providers do not bill a request they refuse, so the call keeps its one reservation. Before, one refusal failed the call, and three refusals in a row ended the nightly atoms phase with most transcripts unread. Reported by @DaCal90 (#13159).
- A free embedding model (local inference or a registered $0 rate) is never refused or stopped by a used-up backfill cap. Before, a restarted backfill embedded nothing more, and three restarts turned off automatic embedding for that source for 24 hours.

### Notes
- With a paid embedding model, a backfill interrupted by a restart still counts its whole cap as spent. That part of #13159 stays open.
