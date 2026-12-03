**A page that another page supersedes now ranks below its replacement when a reranker is on, instead of often coming first.**

<!-- behavior-change: supersede_penalty_survives_rerank -->

### Fixed
- The supersession stage halves a superseded page's fused score before the reranker, but the reranker orders the top results by its own score, so the penalty never reached the order a caller reads. `applyRankPriors`, which already runs after the reranker, now applies the stamped `supersede_penalty` to a superseded row's rerank score when the list holds a current row to prefer. Unreranked lists, which already carry the penalty, are unchanged.
