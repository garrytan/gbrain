**The test for the check after an empty remote read no longer waits forever on a slow night.**

### Fixed
- `test/e2e/jit-off-reads-postgres.test.ts` sent every statement of a transaction to a pooled connection instead of the transaction's own. With provider keys present, `query` runs its vector arm, so the two open transactions held both connections of the test's pool and waited for each other until its 180-second limit. The override now runs the statement on the connection it came from. No product change.
