**Queued paid jobs no longer die with most of the approved amount unspent.**

### Fixed
- Jobs of one paid command, such as `gbrain book-mirror` chapters or Gmail open-loop extraction, now all finish when the work fits the approved amount. Each call used to reserve the price of a full context window, so one call could block the others until they died as `derived_cap_exhausted` or `cost_cap_exceeded`. A text call to Anthropic, OpenAI or Google now reserves what its own request can cost, and a job waits for the calls ahead of it instead of dying after six delays (#13350).
- Calls whose full input can't be measured before sending still reserve the full context window. That covers other providers, proxies, images, files, replayed reasoning and hosted tools.
- A job that stops because earlier calls never reported their cost now says how much was really spent, instead of saying the cap was reached.
- As before, the last call of a group can go over the approved amount, by at most its own maximum cost, because a call that runs alone may start with less room left than that. The question that asks for approval now says so. `gbrain book-mirror` and `gbrain reindex --synopsis` end with what was approved and what was really spent, also when it went over.
