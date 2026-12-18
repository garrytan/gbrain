**Reject non-string or blank entries in `log_ingest` `pages_updated` and guard remote `get_ingest_log` reads against malformed rows.**

### Fixed
- String-item array parameters now reject non-string elements during MCP parameter validation, and `log_ingest` rejects non-string or blank entries in `pages_updated` with `invalid_params` before writing so malformed inputs are never persisted into `ingest_log`.
- Remote `get_ingest_log` now skips pre-existing rows whose stored `pages_updated` is not an array of non-empty strings before querying page access, preventing `internal_error` failures on PGLite and aligning fail-closed read behavior across PGLite and PostgreSQL.
