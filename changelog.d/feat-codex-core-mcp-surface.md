**Added a 24-tool `core` MCP memory surface (<5K tokens), switched `gbrain setup codex` to default to `core` instead of `full`, and added a stderr warning when bare `gbrain serve` defaults to `full`.**

<!-- behavior-change: setup_codex_registers_core_gst4934 -->

### Added
- Added the `core` MCP tool surface (`verbs ⊂ core ⊂ starter ⊂ full`) containing 24 pure memory tools (7 memory verbs, search, query, page reads and writes, graph traversal, conflict and timeline views, correction, identity, conversation mode, salience, and write-request status) with no `request_tools`, skill-management, household, action-policy, or agent-job operations, staying under 5K tokens (~3,850 cl100k tokens and ~3,892 mean OpenAI input tokens versus ~37,543 on `full`).
- Added a stderr warning when bare `gbrain serve` falls back to `full` without `--surface`, `GBRAIN_SURFACE`, or `mcp_surface` config, guiding callers to `--surface core` or `gbrain config set mcp_surface core` while keeping stdout strictly JSON-RPC and keeping explicit `--surface full` silent.

### Changed
- Changed `gbrain setup codex` and `gbrain bootstrap hooks --harness codex` to default to `serve --surface core` instead of `serve --surface full`, cutting Codex per-turn tool schema overhead by ~90% while preserving core-memory tool-call accuracy; users who want the full catalog on Codex can pin `--surface full` or set `mcp.default_surface_codex full`.
