**Tests now pin that a Rust brain answers `get_stats` with `by`, `get_backlinks` with a `type` filter and the empty-`list_pages` notice for a remote caller, the same as PGLite and Postgres.**

### Changed
- Tests only, no behavior change. The fix itself already landed with the Rust page-count read-policy change. A new three-engine test checks that a remote (MCP) caller gets the same page counts from `get_stats` with `by`, the same type check from `get_backlinks`, and the same notice from an empty `list_pages`, and that the counts agree across the three engines. A new store test checks that page counts leave out quarantined, private, below-trust-floor and archived-source pages, and that an unknown trust floor is refused.
