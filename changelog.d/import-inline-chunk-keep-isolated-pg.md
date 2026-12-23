**Inline chunk-keep Postgres tests now run against an isolated test database.**

### Fixed
- Isolated the PostgreSQL test arm in `test/import-inline-chunk-keep.test.ts` using `isolatedPersistencePostgres` so its 1536-dimension fixture no longer collides with earlier 1024-dimension tests on the same shared CI shard database.
