**52 test files that repeated other tests are gone, so the same checks take less CI time.**

### Changed
- Removed 52 test files whose failures another test still catches, or that only checked wording. The cases only those files covered moved into the tests that stay: a file restored by a later commit after a delete, a full sync without a source, full batches of 500 pages, the native iMessage page types and others.
- The conversation-facts property test runs all 30 seeds on Postgres and seeds 1 and 2 on PGLite.
- The check for reads without a source has one known-bad example per mistake, so each is checked by itself.

### Fixed
- `test/chronicle-advisor-source-scope.test.ts` no longer starts failing in January 2027; its dates now follow the clock.
