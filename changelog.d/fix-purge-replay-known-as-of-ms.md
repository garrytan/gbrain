**The purge-replay ledger test asks for a time after the restore, not the same millisecond.**

### Fixed
- `test/purge-replay-used-brain.test.ts` called `get_page` with `known_as_of: new Date().toISOString()` right after the replay recorded a sub-millisecond restore time. When the call landed in the same millisecond, the ledger correctly reported the restore gap and the test failed. It now waits 5 ms first.
