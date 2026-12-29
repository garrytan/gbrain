**An agent can follow links between pages on the opt-in Rust engine.**

### Added
- `resolve_slugs`, `get_backlinks`, `traverse_graph` and `whoami` work on a brain with `"engine": "rust-next"`, as MCP tools, and all but `resolve_slugs` as `gbrain backlinks`, `gbrain graph` and `gbrain whoami`. They find a page by a part of its name, say what links to it now, on a day or ever, follow its links step by step, and tell an agent who it is to the brain.
- An agent that is kept to one source with `GBRAIN_SOURCE` hears it when `remember` puts a fact into another one.

### Fixed
- `recall` on that engine sends an agent as much as its client shows whole, like the other engines. Before, 50 facts could be written to a file instead of being read. Contributed by @DaCal90.
- A link that only a page in quarantine states no longer counts there, and a link in a source that others read too leads into no private source.

<!-- public-surface: no-behavior-change: the opt-in Rust engine refused these commands before -->

What they do differently from PostgreSQL and PGLite is in the [engine reference](docs/reference/engines-internals.md#the-rust-next-engine-a-preview). Nothing changes for other brains.
