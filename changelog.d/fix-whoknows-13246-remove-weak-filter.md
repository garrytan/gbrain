**`gbrain whoknows` and `find_experts` keep naming the people search finds on a brain without a reranker.**

### Fixed
- Take out an unreleased filter that made `gbrain whoknows` and `find_experts` answer with nobody when results had no reranker score, although search had found the right person. Results are ranked as they were in v0.60.881.0. A weak match can still name an unrelated person, which #9543 tracks. Contributed by @DaCal90 (#13246).
