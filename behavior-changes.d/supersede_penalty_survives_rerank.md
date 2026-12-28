---
kind: fix
---
Search and query now carry a superseded page's stamped supersede_penalty into post-rerank ordering when a reranker is on and the reranked results include at least one current (non-superseded) scored page. Previously the supersession stage halved the fused score before reranking, while the cross-encoder reordered the head by its own rerank_score, leaving close superseded pages above current pages. This acts as a rank preference (not a hard pair override for pinned or distant-score rows), keeps unreranked lists unchanged, and turns off when search.rank_priors is false.
