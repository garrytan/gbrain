**Search on a Rust brain over MCP no longer refuses an ordinary local caller.**

### Fixed
- A local MCP (stdio) caller with no grants could not search a Rust brain: keyword search, title search, alias lookup and vector search all stopped with a "needs a capability" refusal. They now return the same rows as PGLite and Postgres. The full `query` tool on a Rust brain still stops at a later read (page trust rows) that the Rust engine does not serve yet.
