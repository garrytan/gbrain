**Stop double-counting failing tests in `check-test-discriminates.sh` when Bun prints a failed-tests recap (#12115).**

### Fixed
- Stopped the `(fail)` line scan in `scripts/check-test-discriminates.sh` at Bun's failed-tests recap header so longer test runs report each failing test once instead of twice while keeping vacuous-failure detection intact (contributed by @DaCal90).
- Added deterministic regression tests in `test/scripts/check-test-discriminates.test.ts` covering both multi-failure and single-failure recap output alongside existing short-run and import-crash checks.
