**A slow test of `gbrain migrate` no longer runs into the time limit of its file.**

### Changed
- Tests only: `test/migrate-engine-copied-facts-part2.serial.test.ts` is two files now. No assertion changed. A test of the move to the Rust engine waits up to 90 seconds for the old brain's commit, as its other waits do.
