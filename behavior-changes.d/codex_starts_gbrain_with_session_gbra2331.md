---
kind: fix
---
`gbrain setup codex` now sets `mcp_lazy_stdio_startup = false` under `[features]` in `$CODEX_HOME/config.toml`, and `gbrain post-upgrade` adds it to an existing setup. Codex 0.180 and newer otherwise start a local MCP server only when a session first calls one of its tools, so gbrain's hooks had nobody to ask and the session got no context from them. The setting applies to every local MCP server in that config. A value you set yourself is kept, so set it to `true` if you don't want this; `gbrain setup codex --remove` deletes only setup's own line.
