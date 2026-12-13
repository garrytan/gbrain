**`gbrain doctor` no longer tells an agent to run `gbrain init --pglite` on a machine whose agent harness reaches gbrain over remote MCP.**

<!-- behavior-change: doctor_mcp_only_no_init_10975 -->

### Fixed
- With no database URL configured (a config without `database_url`, or `gbrain doctor --fast` with no config at all), doctor's `connection` check offered `gbrain init --pglite` as a fix an agent may run without asking, even when Claude Code, Codex or opencode is registered to a remote gbrain over HTTP MCP. Running it writes a PGLite config and creates an empty local brain beside the remote one, the trap the CLI's `no_brain` error closed in #10975. The check now follows `no_brain`: where that error omits its init fix (a remote registration was found, or a harness MCP config could not be read), doctor shows the same guidance, carries no fix and marks the check `fix_unavailable_reason: operator_judgement`. Machines without such a registration keep the `gbrain init --pglite` fix.
