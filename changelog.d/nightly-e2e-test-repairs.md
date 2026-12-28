**Two nightly E2E tests no longer fail on what an earlier test left behind.**

### Fixed
- The duplicate-facts undo tests stop the previous test's background work before they empty the tables, which could deadlock on Postgres.
- The fact-provenance plan test creates the facts vector index it asserts on when an earlier file's embedding migration left it unbuilt.
