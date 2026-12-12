**Rust keyword, title, alias and vector reads now answer a local MCP caller with no grants.**

### Fixed
- A local MCP (stdio) caller with no grants got a "needs a capability" refusal from four kinds of read on a Rust brain: keyword search, title search, alias lookup and vector search. These reads now return the same rows as PGLite and Postgres, and private pages stay hidden. The MCP `search` and `query` tools on a Rust brain still stop at a later read (page trust rows) that the Rust engine does not serve yet.
