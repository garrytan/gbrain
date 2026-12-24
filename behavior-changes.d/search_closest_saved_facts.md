---
kind: default
---
`search` and `query` now add one row headed "Closest saved facts, may not apply". It names up to three facts saved with remember that are closest in meaning to the question, so a saved preference turns up even when it shares no words with the question. When no row is free it takes the place of the last page result if `limit` is 3 or more; with `limit` 1 or 2 every page result stays. Fact rows now have a `slug`: the page the fact is on when the caller may read it, otherwise an empty string. The row needs an embedding provider and never shows a fact the caller may not read. No extra model call is made. `gbrain config set search.query_facts_arm false` turns it off in both, and `query`'s other fact rows with it.
