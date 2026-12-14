<!-- public-surface: no-behavior-change: additive optional wait_ms parameter on existing interactive write operations and surface-truthful pending guidance; no breaking or deprecated surface change -->
**Honor bounded commit waits on interactive MCP writes and keep pending recovery guidance truthful per surface.**

### Fixed
- Interactive MCP write operations (`edit_page`, `capture`, `add_timeline_entry`, `remember`, and `forget`) now accept and honor bounded `wait_ms` (0-30000 ms) without changing write identity or adding schema bytes on `core` or `starter`, while out-of-range values fail closed before admission and preserve the frozen `MEMORY_VERBS_v1` `invalid_params` contract.
- Pending write responses now set `retryable: false` when the caller omitted `request_id`, and remote stdio bridge lost-response failures on persistence mutations never fall through to `retryable: true`.
- Pending hints, deferred write results, initialize instructions, and dynamic tool descriptions now match each session's callable surface, omitting `get_write_request` on `verbs` and omitting full-only `applied: true` or `put_pages` hints on `core` and `starter`.
