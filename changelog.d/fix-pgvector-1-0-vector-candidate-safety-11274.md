**Keep Postgres vector fallback tests passing on pgvector 1.0.0.**

### Fixed
- Explicitly disabled `hnsw.iterative_scan` in the two pre-0.8 fallback tests in `test/e2e/vector-candidate-safety-postgres.test.ts` and reset it in `finally` so those tests exercise the exact fallback when pgvector 1.0.0 enables iterative scans by default (Fixes #11274).
