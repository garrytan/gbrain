**Keep Postgres vector fallback tests passing on pgvector 1.0.0.**

### Fixed
- Explicitly disabled `hnsw.iterative_scan` when supported by the installed extension in the two pre-0.8 fallback tests in `test/e2e/vector-candidate-safety-postgres.test.ts`, wrapped session overrides in `try`/`finally`, and reset it on exit so both tests exercise the exact fallback when pgvector 1.0.0 enables iterative scans by default (Fixes #11274).
