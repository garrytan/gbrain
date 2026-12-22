---
kind: add
---
When search.supersession_promote is enabled (default false), promoted canonical pages emit a conditional single-line [ACTIVE, supersedes ...] marker (capped at 160 characters) on the result and into the cross-encoder reranker and System One evidence gate, with zero tag overhead on clean non-superseded control pages. The rerank pool co-retains superseded anchors alongside their promoted canonicals within a shared 35 percent tail-displacement budget and keeps egress-denied promoted rows out of external reranker calls.
