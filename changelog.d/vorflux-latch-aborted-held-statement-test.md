**A test that checks that an aborted PGLite write is not applied no longer fails by mistake on a slow machine.**

### Changed
- The nested-transaction test that aborts a held write now keeps the nested transaction open with explicit signals instead of timers. Before, a stalled event loop could let the nested transaction end before the abort, so correct code looked broken. The test checks the same behavior on PGLite and on Postgres, and it still fails when the abort check is removed. No product code changed.
