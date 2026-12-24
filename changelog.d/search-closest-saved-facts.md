**`search` and `query` now show the saved facts closest to the question, so a preference turns up even when it shares no words with it and the brain holds many facts.**

### Added
- One result row headed "Closest saved facts, may not apply" names up to three facts saved with `remember`, picked by meaning. When a search has a reranker, the facts travel in the request it already makes, and the reranker picks the three. There is no extra model call and no new setting.
- `search` now returns the saved facts that match a question as rows of their own in free slots, as `query` already did.

### Changed
- At a full row count the closest-facts row takes the last page row's place, from `limit: 3` on. With `limit: 1` or `2` every page row stays.
- Every row now has a `slug`. On a fact row it is the page the fact is on, or its entity's page, when the caller may read that page, and an empty string otherwise.

### Notes
- The row needs an embedding provider. It is left out with an offset, a date, type or language filter and `match: "keyword"`, and when the caller may read no saved fact. It can show facts that don't apply to the task.
- With a `llama-server-reranker` or `typesafe` reranker, similarity alone picks the facts.
- `gbrain config set search.query_facts_arm false` turns fact rows off in both.

<!-- behavior-change: search_closest_saved_facts -->
