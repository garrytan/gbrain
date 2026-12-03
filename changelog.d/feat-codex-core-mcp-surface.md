**Added a 25-tool `core` MCP memory surface (<5K tokens), switched `gbrain setup codex` to default to `core` instead of `full`, and added a stderr warning when bare `gbrain serve` defaults to `full`.**

<!-- behavior-change: setup_codex_registers_core_gst4934 -->

### Added
- Added the `core` MCP tool surface (`verbs ⊂ core ⊂ starter ⊂ full`) containing 25 pure memory tools (7 memory verbs, search, query, page reads and writes, graph traversal, timeline writes and views, conflict checks, correction, identity, conversation mode, salience, and write-request status) with no `request_tools`, skill-management, household, action-policy, or agent-job operations, staying under 5K tokens (3,676 model-visible cl100k tokens and 4,006 full JSON cl100k tokens versus 40,745 on `full`).
- Added a stderr warning when bare `gbrain serve` falls back to `full` without `--surface`, `GBRAIN_SURFACE`, or `mcp_surface` config, guiding callers to `--surface core` or `gbrain config set mcp_surface core` while keeping stdout strictly JSON-RPC and keeping explicit `--surface full` silent.
- Routed `gbrain config set|get|unset mcp_surface` to the file plane (`~/.gbrain/config.json`) with surface validation so `gbrain serve` picks up the change on restart.

### Changed
- Changed `gbrain setup codex` and `gbrain bootstrap hooks --harness codex` to default to `serve --surface core` instead of `serve --surface full`, cutting Codex per-turn tool schema overhead by ~90% while preserving core-memory tool-call accuracy; users who want the full catalog on Codex can pin `--surface full` or set `mcp.default_surface_codex full`.
