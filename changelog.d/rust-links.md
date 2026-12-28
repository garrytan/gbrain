**An agent can follow links between pages on the opt-in Rust engine.**

### Added
- `resolve_slugs`, `get_backlinks`, `traverse_graph` and `whoami` work on a brain with `"engine": "rust-next"`, as MCP tools, and all but `resolve_slugs` as `gbrain backlinks`, `gbrain graph` and `gbrain whoami`. They find a page by a part of its name, say what links to it now, on a day or ever, follow its links step by step, and tell an agent who it is to the brain.

What they do differently from PostgreSQL and PGLite is in the [engine reference](docs/reference/engines-internals.md#the-rust-next-engine-a-preview). Nothing changes for other brains.
