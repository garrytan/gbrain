**Keyless brains index and pin code checkouts, and gbrain setup adopts a plain gbrain serve entry.**

### Fixed
- `gbrain reindex-code` on a keyless brain rebuilds code chunks and symbols for free instead of stopping on "This brain has no explicit embedding model", so a sync tool that reindexes and then pins the checkout finishes.
- `gbrain setup claude-code` and `gbrain setup codex` adopt a plain `<gbrain> serve` MCP entry another tool registered for this install instead of refusing it with `setup_owner_conflict`, keeping the tool surface it already served.

<!-- behavior-change: reindex_code_keyless_free_rebuild -->
<!-- behavior-change: setup_adopts_plain_serve_entry -->
