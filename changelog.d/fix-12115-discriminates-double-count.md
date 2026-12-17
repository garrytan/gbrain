**`check-test-discriminates.sh` now counts each failing test once when Bun lists the failed tests a second time under its recap header (#12115).**

### Fixed
- Stopped the failing-test count in `scripts/check-test-discriminates.sh` at Bun's `N tests failed:` recap header (singular or plural), so the `Discrimination test:` line that PRs paste adds up to the file's test count on longer runs where Bun lists every failure twice; `VACUOUS FAILURE` detection still counts zero for crashes that fail no test (#12115).
