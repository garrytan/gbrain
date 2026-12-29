---
important: security
---
**What a call adds on its own now comes only from the sources its connection may read.**

### Fixed
- Recent facts beside a result, `delta`, `context_pack` and the names in a `think` question use the connection's read list, also when the source it writes to is not on that list.
- `get_ingest_log` shows a remote reader no part of a local path, also when the path holds spaces.
