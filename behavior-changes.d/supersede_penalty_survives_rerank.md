---
kind: fix
---
Search and query now rank a page that another page supersedes (a supersedes link) below the page that replaces it when a reranker is on, which is the default. The supersession stage halved the page's fused score, but the reranker orders the top results by its own score, which never saw that penalty, so a superseded page the reranker liked still came first; only its superseded flag showed. The penalty is now applied to the reranked order too. Results without a reranker were already right, and search.rank_priors false turns this off along with the other rank priors.
