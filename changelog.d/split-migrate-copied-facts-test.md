**The full test run no longer stops at a move test that needed more than its five minutes.**

### Fixed
- `test/migrate-engine-copied-facts.serial.test.ts` ran 21 moves in one file and hit the 300 second limit per file on a slow runner. The same tests are now in two files.
