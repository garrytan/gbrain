**On the opt-in Rust engine, agents see search results themselves instead of a note that the answer was too long.**

### Fixed
- With `"engine": "rust-next"`, `search`, `query` and `recall` over MCP now answer in parts of up to 24,000 bytes, or 45,000 if the call names a size, as on the other engines. The best results come first, and a line says how many are here and gives the call for the next part. Until now a longer answer reached Claude Code only as a file name or a warning.
- `get_backlinks`, `traverse_graph`, `delta`, `entity_timeline`, `context_pack` and `list_write_conflicts` keep to 45,000 bytes there and say what is left out and how to get it. `delta` gives the rest at its next call.
- `get_page` with `include_content` sends a page's text once instead of twice, and a page over 500,000 characters comes line by line.

Commands on the brain's own machine still print everything. Contributed by @DaCal90, who found it and measured it.

<!-- public-surface: no-behavior-change: only the opt-in rust-next engine answers these tools differently -->
