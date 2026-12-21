---
bump: patch
---

**Inherit pinned date bounds across keyword search cursors, hide OAuth-only agent-job tools from stdio catalogs without an agent grant, and return `page_revision` when `remember` appends to an entity page.**

### Fixed

- Inherited pinned `since` and `until` bounds from verified `d1.` keyword search cursors when follow-up calls omit them or repeat the same relative duration, while continuing to reject conflicting explicit dates, changed relative durations, non-ISO or forged cursor payloads, and legacy bound-less cursors.
- Hid `submit_agent` and `get_agent_job` from MCP stdio `tools/list`, `request_tools` discovery, hidden-tool widen hints, and unknown-tool suggestions when the session carries no `agent` scope grant while leaving HTTP OAuth agent-job listing and dispatch unchanged.
- Populated `page_revision` on committed, replayed, and batch `remember` receipts whenever a fact appends to an entity page's `## Facts` fence, keeping QM memory-provider contracts unchanged.
