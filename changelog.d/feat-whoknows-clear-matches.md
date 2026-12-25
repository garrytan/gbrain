**`gbrain whoknows` and `find_experts` name only people whose page clearly supports the topic, and say so when nobody does.**

<!-- behavior-change: whoknows_clear_matches_13246 -->

### Fixed
- A topic nobody in the brain knows no longer gets a list of names. When at least one person or company clearly matches, only those are listed and a notice says how many weaker matches were left out. When nobody does, the answer starts with "Nobody clearly matches." and lists up to three of the closest pages, each marked `match: "weak"`. An empty list now means the search found nobody at all.
- A person clearly matches when their page holds all the topic's words, or the reranker scores it 0.45 or higher, or, when the reranker gave no score, its similarity is above the line measured for the brain's embedding model. A missing reranker score never removes anyone.
- The local `gbrain whoknows` and `gbrain eval whoknows` now search federated sources too, like `gbrain search`. `GBRAIN_SOURCE` still narrows them to one source.
- `gbrain eval whoknows` passes an `expect_no_match` row when no clear match comes back.

The similarity lines were set on 40 made-up pages and on the same topics they were checked with. On topics held out from that, 1 to 4 of 48 unrelated ones still named someone. An embedding model or vector width that was not measured counts by words only. Details and numbers are in `docs/guides/whoknows.md`.

Contributed by @DaCal90 (#13246) and @Kkkkkuro (#9006, #9543).
