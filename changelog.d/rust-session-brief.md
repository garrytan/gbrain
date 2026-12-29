**An agent on the opt-in Rust engine gets a brief at the start of a session, what is new since then, and an answer to a broad question.**

### Added
- `context_pack`, `delta` and `synthesize` work on a brain with `"engine": "rust-next"`, as MCP tools and as `gbrain context-pack`, `gbrain delta` and `gbrain synthesize`. A brief has the cards of the people and things that a session is about, with what is open and the newest facts. `delta` has the pages and facts that came since a time, or since the same session last asked. Private notes are in them for the brain's owner only, and `include_private: false` or `gbrain config set context.private_notes false` leaves them out. `synthesize` answers a broad question with the page of each claim, from the pages and facts that the caller may read; it needs a chat model that is set up, and each answer costs money.

### Fixed
- On the opt-in Rust engine, a fact that another one replaces ends on the day the new one begins, not on the day it was replaced.

<!-- public-surface: no-behavior-change: the opt-in Rust engine refused these commands before -->

What they do differently from PostgreSQL and PGLite is in the [engine reference](docs/reference/engines-internals.md#the-rust-next-engine-a-preview). Nothing changes for other brains.
