**Stop double-counting failing tests in `check-test-discriminates.sh` when Bun prints a failed-tests recap (#12115).**

### Fixed
- Updated the `(fail)` line counter in `scripts/check-test-discriminates.sh` to discard only Bun's trailing failed-tests recap block before the pass summary so longer test runs report each failing test once without dropping failures when test output prints recap-shaped text, while keeping vacuous-failure detection intact (contributed by @DaCal90).
- Added deterministic regression tests in `test/scripts/check-test-discriminates.test.ts` covering multi-failure recap output, single-failure recap output, and recap-shaped lines emitted in test stdout alongside existing short-run and import-crash checks.
