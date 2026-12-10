**The OpenClaw per-turn rule now names OpenClaw's real tool route instead of a `tool_call` tool that does not exist.**

### Fixed
- `gbrain setup openclaw` renders the rule as `tool_search` → `tool_describe` → `dispatch_action` (`{id, args}`) on the Tool Search surface, and names the Code Mode route (`exec`, `catalog.search`, `MCP.<server>`) that OpenClaw engages by default for preferred models (#11371, #8733).
- `docs/mcp/OPENCLAW.md` and the key-files reference describe both routes.
