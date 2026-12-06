**Remote MCP catalogs now hide suspended code-read tools and MCP-only machines no longer tell agents to auto-initialize an empty local brain.**

<!-- behavior-change: mcp_remote_catalog_and_no_brain_guidance -->

### Fixed
- Marked the six suspended code-read operations (`code_callers`, `code_callees`, `code_def`, `code_refs`, `code_blast`, `code_flow`) as local-only and regenerated the operation manifest and tool catalogs so HTTP MCP `tools/list`, `request_tools`, remote bridges, and token grant builders never advertise or accept them while trusted local CLI callers keep working and the in-handler remote guard stays in place.
- Updated `no_brain` guidance in `src/core/engine-connect.ts` to detect enabled remote HTTP gbrain MCP registrations in Claude Code, Codex, and opencode and omit the automatic `gbrain init` fix so agents use remote MCP tools instead of initializing an empty local shadow brain.
