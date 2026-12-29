**An agent can keep notes, add to timelines and correct itself on the opt-in Rust engine.**

### Added
- `capture`, `add_timeline_entry`, `correct` and `memory_conversation_mode` work on a brain with `"engine": "rust-next"`, as MCP tools, and the first three as `gbrain capture`, `gbrain timeline-add` and `gbrain correct`. They keep a text as a page of its own, add one dated line to a page, save the rule a user states together with the fact it puts right, and tell an agent how much to remember in this conversation.

### Fixed
- `whoami` on that engine says in `facts_source` where `remember` saves, if that isn't where pages go, and an agent without a name saves to the one source it can read, whatever others there are. Reported by @DaCal90.
- `gbrain capture "..." --quiet` prints only the page's name, as its help says, on every engine. It printed the whole receipt.
- `gbrain capture` of a file with Windows line ends gives the page a title without a stray line end, on every engine.

What they do differently from PostgreSQL and PGLite is in the [engine reference](docs/reference/engines-internals.md#saving-on-the-rust-next-engine). Nothing changes for other brains.

<!-- public-surface: no-behavior-change: the opt-in Rust engine refused these commands before -->
