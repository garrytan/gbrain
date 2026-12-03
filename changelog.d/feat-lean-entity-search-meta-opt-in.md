<!-- behavior-change: lean_mcp_payloads_default_gst4959 -->
**Remote MCP entity, search, query, and recall responses now default to lean payloads with full diagnostic metadata behind an explicit include_meta opt-in.**

### Changed
- Lean remote MCP responses omit verbose diagnostic metadata by default, including retrieval stage timings, happy-path delivery and projection status, unbound single-user access metadata, and ride-along hot memory, while preserving every active degradation, safety, trust, room, access-control, paging, and citation field.
- Lean remote entity cards keep core identity, summary, edges, counts, facts, records, trust markers, and degraded coverage while moving referenced_by previews, edge context snippets, alias guidance, aka sources, and identity excerpts behind include_meta.
- Added the include_meta boolean parameter on entity, search, query, and recall across verbs, starter, and full surfaces alongside request-level _meta.include_meta and _meta.hot_memory opt-in controls, while keeping local CLI callers, thin clients, and _meta.hot_memory off overrides unchanged.
