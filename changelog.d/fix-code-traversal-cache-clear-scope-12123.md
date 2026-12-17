**Traversal cache clears now require an explicit source target or `all_sources` opt-out and preview the real wipe scope on dry runs.**

### Fixed
- Require an explicit `source_id` or `all_sources` flag in `code_traversal_cache_clear` instead of inheriting an implicit CLI source, an unbound stdio MCP default source, or read-scope sentinels such as `__all__` and `__none__`, rejecting ambiguous calls with `invalid_params` before dry-run preview or storage access (#12123).
- Return `source_id` as `null` in `code_traversal_cache_clear` dry-run previews whenever `all_sources` is true so preview output matches live execution (#12123).
