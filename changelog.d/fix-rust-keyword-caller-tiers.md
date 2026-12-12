**Rust keyword, title, alias, vector and page trust reads now answer a local MCP caller with no grants, and MCP search and query on a Rust brain stop before they write anything.**

### Fixed
- A local MCP (stdio) caller with no grants got a "needs a capability" refusal from four kinds of read on a Rust brain: keyword search, title search, alias lookup and vector search. These reads now return the same rows as PGLite and Postgres, and private pages stay hidden.
- The Rust engine now serves page trust rows (the trust tier, write origin and guest flag of pages), with the same rows as PGLite and Postgres. A seeded copy of a brain refuses this read by name, because the copy has no record of which pages were flagged.
- The MCP `search` and `query` tools, and `gbrain search` and `gbrain query`, on a Rust brain now stop at once with a typed "needs the raw_sql capability" refusal. Before, a call that got far enough recorded the matched pages as retrieved and then failed. PGLite and Postgres answers are unchanged.
