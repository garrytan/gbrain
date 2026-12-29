**An agent can recall facts and keep a question to one source on the opt-in Rust engine.**

### Added
- `recall` and `search` work on a brain with `"engine": "rust-next"`, as MCP tools and as `gbrain recall` and `gbrain search`. `recall` finds saved facts by person or thing, by exact text or by question, and asks back when several have the name.
- `source_id`, `source_ids`, `--source`, `GBRAIN_SOURCE` and `.gbrain-source` keep `query`, `search` and `recall` on that engine to the sources they name. Until now it refused them.

What it does differently from PostgreSQL and PGLite is in the [engine reference](docs/reference/engines-internals.md#the-rust-next-engine-a-preview). Nothing changes for other brains.
