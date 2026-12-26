---
kind: fix
---
gbrain whoknows and find_experts now list only people and companies whose page clearly supports the topic, and say how many weaker matches they left out. When nobody clearly matches they say "Nobody clearly matches." and list up to 3 of the closest pages, each marked match: weak. Before, they listed whatever search found nearest, also for a topic nobody knows. A page is never left out because the reranker gave it no score. The local whoknows command now also searches your federated sources; set GBRAIN_SOURCE to search one source only.
