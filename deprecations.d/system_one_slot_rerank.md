---
surface: config-key
name: decide.slots.rerank.*
replacement: search.reranker.model
owner: garrytan
remove_after: 2027-01-12
---
System One's search reranking (`gbrain decide enable rerank`) will be removed, with every setting under `decide.slots.rerank`. It is off unless you switched it on, so nothing changes if you never did. Jev as your search reranker stays: set `search.reranker.model` to `typesafe:jev-1.13.0` and `search.reranker.enabled` to `true`. If `gbrain decide enable rerank` set those two for you, they stay as they are and you do nothing. What goes is this second switch for it. Until it is removed it works as before and prints a warning; afterwards a saved setting does nothing. No page or fact changes.
