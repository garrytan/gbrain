**Fresh PGLite brains now initialize directly from a generated schema snapshot instead of replaying 342 migrations, and interactive human terminals no longer print raw `[AGENT]` or `[SHOW USER]` directive blocks.**

<!-- behavior-change: pglite_fresh_schema_and_tty_agent_blocks_gst4901 -->

### Fixed
- Fresh PGLite initialization now applies a canonical generated SQL schema snapshot directly at the current schema version rather than replaying 342 historical migrations from version 1, cutting on-disk `initSchema()` time by 46% to 62% with verified catalog, vector-dimension, FTS-language, sequence, and seed parity across all supported profiles.
- Interactive human terminals now receive plain readable guidance instead of `[AGENT]`, `[/AGENT]`, `[SHOW USER]`, `[/SHOW USER]`, and agent-relay framing across `init`, `post-upgrade`, consent refusals, `advisor`, Google setup, connector auth, and CLI notices while preserving every command, warning, risk, and exit code.
- Piped invocations, non-TTY callers, agent harnesses running inside a PTY, and callers setting `GBRAIN_AGENT_OUTPUT=1` keep full `[AGENT]` and `[SHOW USER]` blocks unchanged.
