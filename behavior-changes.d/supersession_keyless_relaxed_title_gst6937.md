---
kind: add
---
When search.supersession_promote is enabled (default false), keyless and vector-fallback searches without text embeddings fuse relaxed title-arm matches at 0.05x weight instead of full lexical weight so common-word title hits do not outrank exact keyword hits or promoted canonical pages. Exact title matches keep full weight, and leaving search.supersession_promote false (or setting GBRAIN_SEARCH_SUPERSESSION_PROMOTE=0) preserves the prior unsplit title fusion weight.
