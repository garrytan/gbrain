---
important: data-loss
---
**Two things you told GBrain both stay when they only sound alike. A fact ends when you correct it, not when a new one resembles it.**

### Fixed
- `remember` with `content_origin: "user_said"` no longer ends an older fact just because the two sentences are close. "Works in Lisbon" and "works in Porto" can be a correction or two jobs. Both now stay, and the reply names the older one in `similar_fact_ids`, with the call that ends it if this was a correction (#14809).
- `remember` with `replaces` also works when both facts are saved already. It ends the one you name and leaves one copy of the new one. Before, it refused with `replaces_duplicate`.
- When you confirm or replace a fact, only the agent's guesses beside it end. Something you may have said yourself stays, and the reply names it.

Contributed by @DaCal90.

<!-- behavior-change: said_facts_both_stay_14809 -->
