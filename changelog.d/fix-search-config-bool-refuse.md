**`gbrain config set` now refuses `yes`, `on` and other values that eleven search switches would silently read as off.**

### Fixed
- `gbrain config set search.expansion yes` printed `Set search.expansion = yes`, but the reader only accepts `true` or `1`, so the switch stayed off. The same held for `search.cache.enabled`, `search.intentWeighting`, `search.keywordOrFallback`, `search.reranker.enabled`, `search.unified_multimodal`, `search.unified_multimodal_only`, `search.cross_modal.llm_intent`, `search.contextual_retrieval_disabled`, `search.graph_signals` and `search.autocut`. These keys now take `true`, `false`, `1` or `0` and refuse anything else with exit 2 and nothing written, as `search.title_qualified` already does.
