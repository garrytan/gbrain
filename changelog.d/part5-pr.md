**Rust brains support more typed storage operations while the engine remains opt-in.**

### Changed
- Add typed storage operations for access checks, credentials, persistence records, page cleanup, segmented content, retrieval feedback, and background jobs.
- Keep shared SQL behavior for PGLite and Postgres, with explicit Rust capability refusals for unsupported operations.
- Rust timeline uses UTC only; non-UTC session zones refuse.
- Add cross-engine regression tests for populated records, source boundaries, transaction ordering, and timestamp values.
- Preserve changes from the current master branch. The Rust engine does not become the default engine.
