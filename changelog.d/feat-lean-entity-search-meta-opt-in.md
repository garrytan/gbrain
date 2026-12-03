<!-- behavior-change: lean_mcp_payloads_default_gst4959 -->
**Remote MCP tool responses now default to lean payloads with full diagnostic metadata behind an explicit include_meta opt-in.**

### Changed
- Lean remote MCP responses omit routine diagnostic metadata by default across MCP tools, including retrieval stage timings, happy-path delivery and projection status, current source freshness, unbound single-user access metadata, and ride-along hot memory, while preserving every active degradation, non-current source freshness, CRAG escalation, safety, trust, room, access-control, paging, and citation locator field.
- Lean remote entity cards keep core identity, summary, edges, counts, facts, records, trust markers, and degraded coverage while moving referenced_by previews, edge context snippets, alias guidance, aka sources, and identity excerpts behind include_meta, and batch entity names next hints carry include_meta and explicit source pins for remote callers.
- Added the include_meta boolean parameter on entity, search, query, and recall across verbs, starter, and full surfaces to restore full cards and diagnostics without turning on hot memory, while request-level _meta.include_meta and _meta.hot_memory control hot memory opt-in and opt-out across any remote MCP call without affecting write idempotency digests.
