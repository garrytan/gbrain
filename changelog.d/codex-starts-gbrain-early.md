**Codex sessions get gbrain's context again from the first prompt.**

<!-- behavior-change: codex_starts_gbrain_with_session_gbra2331 -->

### Fixed
- Codex 0.180 starts a local MCP server only when a session first calls one of its tools. gbrain's hooks ask that server, so a Codex session wired by `gbrain setup codex` got no context from them, and nothing said so. Setup now sets `mcp_lazy_stdio_startup = false` under `[features]` in `$CODEX_HOME/config.toml`, and `gbrain post-upgrade` adds it to an existing install.
- A value you set yourself is kept, and `gbrain setup codex --remove` deletes only setup's own line. The setting applies to every local MCP server in that config, as Codex did before 0.180.
