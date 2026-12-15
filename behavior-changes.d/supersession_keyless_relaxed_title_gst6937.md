---
kind: fix
---
On keyless and vector-fallback searches without text embeddings, relaxed title-arm matches now fuse at 0.05x weight instead of full lexical weight so common-word title hits do not outrank exact keyword hits or promoted canonical pages. Exact title matches keep full weight, and setting search.supersession_promote false restores the prior unsplit title fusion weight.
