**Improve multi-hop conversation search recall by expanding default rerank depth, scoring sibling conversation chunks before reranking, and admitting rare keyword hits into the reranker pool.**

### Fixed
- Expand the default reranker candidate window to track caller `limit` up to 50 when `reranker.topNIn` is omitted instead of clipping at 25, while keeping cache rows segregated via `KNOBS_HASH_VERSION`.
- Fetch bounded sibling chunks (up to 6 per page) for multi-chunk `conversation` pages through the authorized visibility-safe window reader, score them against the query embedding so up to 2 chunks per page reach the reranker, and collapse back to the single highest-reranked chunk per conversation page before temporal boosting and token budgeting.
- Admit up to 6 rarity-ranked relaxed keyword candidates into reserved tail slots of the reranker pool when strict keyword matches are scarce (fewer than 5) without allowing them to vote in reciprocal rank fusion.
