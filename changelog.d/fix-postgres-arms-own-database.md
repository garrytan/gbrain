**Each test file in the Postgres test jobs gets its own database.**

### Changed
- The files that shared a job's Postgres database could fail because of what an earlier file left there. Each file now runs on its own copy of a freshly migrated database.
