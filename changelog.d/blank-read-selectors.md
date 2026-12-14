**Code graph and backlink lookups now reject blank source and referrer filters instead of widening results.**

### Fixed
- `code_callers`, `code_callees`, `code_blast` and `code_flow` now return an invalid-parameter error on an explicit blank `source_id` in direct handler calls and whitespace-only tool calls instead of widening to all sources. `get_backlinks` now returns an invalid-parameter error on an explicit blank `--type` flag on the CLI, direct handler calls and whitespace-only tool calls in both link-row and grouped-page modes instead of dropping the filter, while keeping standard MCP empty-string optional-parameter normalization for read operations. Omit the argument to keep the usual default. Contributed by @Masashi-Ono0611 ([#11635](https://github.com/garrytan/gbrain/issues/11635), [#11643](https://github.com/garrytan/gbrain/pull/11643), [#11665](https://github.com/garrytan/gbrain/issues/11665)).

<!-- behavior-change: blank_read_selectors -->
