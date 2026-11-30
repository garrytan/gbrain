**Keyless brains index and pin code checkouts, restored checkouts keep syncing, and gbrain setup adopts a plain gbrain serve entry.**

### Fixed
- `gbrain reindex-code` on a keyless brain rebuilds code chunks and symbols for free instead of stopping on "This brain has no explicit embedding model", so a sync tool that reindexes and then pins the checkout finishes.
- A source checkout restored at its recorded path (a snapshot or backup restore, a rebuilt container) re-stamps itself on the next managed write on the same machine, when its ownership records match and its Git HEAD contains the last synced commit, instead of blocking every sync with `recovery_required` until a host-admin self-transfer runs.
- `gbrain setup claude-code` and `gbrain setup codex` adopt a plain `<gbrain> serve` MCP entry another tool registered for this install instead of refusing it with `setup_owner_conflict`.

<!-- behavior-change: reindex_code_keyless_free_rebuild -->
<!-- behavior-change: restored_checkout_restamps_itself -->
<!-- behavior-change: setup_adopts_plain_serve_entry -->
