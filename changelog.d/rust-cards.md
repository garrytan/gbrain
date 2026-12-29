**An agent can ask who somebody is on the opt-in Rust engine.**

### Added
- `entity`, `entity_timeline` and `get_recent_salience` work on a brain with `"engine": "rust-next"`, as MCP tools and as `gbrain entity`, `gbrain entity-timeline` and `gbrain salience`: a card with what is open, relationships with their dates, the newest facts and the pages that link there; what happened to somebody and when; and which pages changed lately.

<!-- public-surface: no-behavior-change: the opt-in Rust engine refused these commands before -->

What they do differently from PostgreSQL and PGLite is in the [engine reference](docs/reference/engines-internals.md#the-rust-next-engine-a-preview). Nothing changes for other brains.
