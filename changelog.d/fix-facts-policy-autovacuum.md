**The facts read-policy E2E test no longer deadlocks with autovacuum.**

### Fixed
- `test/facts-policy-after-limit-13172.test.ts` disables autovacuum on the tens of thousands of facts it inserts for the run and restores the table setting afterwards, so the row-level-security test's `ALTER TABLE facts` no longer deadlocks with an autovacuum worker.
