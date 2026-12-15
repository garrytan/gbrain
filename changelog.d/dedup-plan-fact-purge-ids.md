**Deduplicate fact-purge target selection by routing `planFactPurge` through `engine.planFactPurgeIds`.**

### Changed
- Replace the duplicate inline SQL query in `src/core/facts/purge.ts` with `engine.planFactPurgeIds`, normalize `planFactPurgeIds` row IDs to JavaScript numbers across PostgreSQL and PGLite, and remove the unused `unbackedEntitySql` import, backed by delegation and three-backend parity tests across PGLite, PostgreSQL, and Rust `redb`.
