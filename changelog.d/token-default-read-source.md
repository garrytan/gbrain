<!-- behavior-change: token_default_read_source -->

**An access token with several sources can search its own source first and reach the others only when a call names them.**

### Added
- `gbrain auth rescope --token <name> --default-read write-source` keeps reads that name no source in the token's write source. `source_id`, `source_ids` and `__all__` still reach every granted source, and the setting never adds one. Existing tokens are unchanged (`granted-sources`). Works on both HTTP servers.
